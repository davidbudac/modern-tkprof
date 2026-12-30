import { Fragment, useMemo, useRef, useState, type PointerEvent } from 'react'
import type { TraceDoc } from '../data/doc'
import type { ID } from '../data/types'
import { sessionLabel } from '../data/fileset'
import { fmtDur, fmtInt, fmtWall } from '../data/format'
import { scopeOf, type Scope } from '../state/store'
import { useAxis, waitScopeKey } from '../data/scopedstmts'
import { useStore, useActions, useStoreApi } from '../state/session'
import { sourceOf, useSourceQuery } from '../data/source'
import { fitTicks, tickLabel, ticks } from '../data/scale'
import { useAxisFit } from '../components/useAxisFit'
import { ariaSort, toggleSort, type SortState } from '../components/keyNav'
import { roleLabel, roleOfClass, type Role } from '../components/colors'
import { Shimmer } from '../components/motion'
import { StmtLink } from '../components/StmtLink'
import { LineRef } from '../components/LineRef'
import { clockOffsetUs } from '../data/sessionlanes'
import { DEFAULT_NAME_OPTS, objInfo, objText } from '../data/objnames'
import {
  freshAnswer, lockIdNames, lockModeName, lockResources, offsetTicks, queueLayout, staircase, LOCK_WAIT_ROWS,
  type LockGroup, type LockResource, type StairTick, type StripRow,
} from '../data/lockqueue'
import '../styles/lockqueues.css'

const ROW_H = 24
const AXIS_H = 20
/** the candidate commits and rollbacks a staircase lists in words at first */
const TICKS_LISTED = 8
/** resources listed at first, and added by "show more" */
const PAGE = 100

type SortKey = 'res' | 'sessions' | 'waits' | 'us' | 'longest' | 'drain'
const sortValue: Record<SortKey, (r: LockResource) => number | string> = {
  res: (r) => r.label, sessions: (r) => r.sessions, waits: (r) => r.waits.length, us: (r) => r.us, longest: (r) => r.longest, drain: (r) => r.drainUs,
}

/**
 * The lock queues (the Timeline's "by lock"): a row per locked resource the sessions of the scope waited for (an enqueue: the lock
 * type and its two ids), most total wait first, with a strip of its waits on the Timeline's axis, stacked by arrival. A row opens
 * to its staircase: a bar per waiter, the releases on an axis of their own with the gaps between them, and the other sessions'
 * commits and rollbacks as candidate ticks. The trace does not record who held a lock, so no holder is named. Drag on a strip to
 * set the window.
 */
export function LockQueues({ doc }: { doc: TraceDoc }) {
  const actions = useActions()
  const store = useStoreApi()
  const state = useStore((s) => s)
  const scope: Scope = scopeOf(state)
  const win = state.window
  const source = sourceOf(doc)
  const q = useSourceQuery(source, `lockwaits:${waitScopeKey(scope)}`,
    (signal) => (source.ready ? source.lockWaits(scope, LOCK_WAIT_ROWS, signal) : null), 'lockwaits')
  const data = freshAnswer(q) // the answer of the scope before this one is not shown under this one's words
  const lr = useMemo(() => (data ? lockResources(data, doc) : null), [data, doc])
  const [sort, setSort] = useState<SortState>({ key: 'us', dir: 'desc' })
  const [open, setOpen] = useState<string | null>(null)
  const [shown, setShown] = useState(PAGE)

  const sorted = useMemo(() => {
    if (!lr) return []
    const f = sortValue[sort.key as SortKey], dir = sort.dir === 'asc' ? 1 : -1
    return [...lr.resources].sort((a, b) => { // the data's order (most total wait first) breaks ties
      const va = f(a), vb = f(b)
      return va === vb ? 0 : typeof va === 'number' && typeof vb === 'number' ? (va - vb) * dir : String(va).localeCompare(String(vb)) * dir
    })
  }, [lr, sort])
  const rows = sorted.slice(0, shown)

  const scoped = useAxis(doc) // the selected files' / sessions' range, else the whole trace
  // with waits of another tim clock left out, that range spans both clocks' tims: the resources' own range is the axis
  const full = useMemo(() => {
    if (!lr || lr.otherClocks === 0 || lr.resources.length === 0) return scoped
    const lo = Math.min(...lr.resources.map((r) => r.from)), hi = Math.max(...lr.resources.map((r) => r.to))
    return hi > lo ? { base: lo, span: hi - lo } : scoped
  }, [scoped, lr])
  // a window inside the range is the axis (as the lanes zoom to it)
  const inRange = win && win.endTim > full.base && win.startTim < full.base + full.span ? win : null
  const base = inRange ? Math.max(inRange.startTim, full.base) : full.base
  const span = (inRange ? Math.min(inRange.endTim, full.base + full.span) : full.base + full.span) - base
  const axisFit = useAxisFit<HTMLDivElement>()
  const strips = useMemo(() => {
    const m = new Map<string, StripRow>()
    for (const s of queueLayout(rows, { from: base, to: base + span, width: axisFit.width, rowH: ROW_H })) m.set(s.key, s)
    return m
  }, [rows, base, span, axisFit.width]) // eslint-disable-line react-hooks/exhaustive-deps

  // the colour of a wait is its event's class; the modes get a pattern only when more than one was asked for
  const roleOf = useMemo(() => {
    const roles = doc.events.map((e) => roleOfClass(e.class, e.idle))
    return (event: ID): Role => roles[event] ?? 'other'
  }, [doc])
  const legend = useMemo(() => {
    const types = new Map<string, { role: Role; events: Set<string> }>(), modes = new Set<number>()
    for (const r of lr?.resources ?? []) for (const x of r.waits) {
      modes.add(x.mode)
      const t = types.get(x.type) ?? { role: roleOf(x.event), events: new Set<string>() }
      t.events.add(doc.events[x.event]?.name ?? '')
      types.set(x.type, t)
    }
    return { types: [...types].sort((a, b) => (a[0] < b[0] ? -1 : 1)), modes: [...modes].sort((a, b) => b - a) }
  }, [lr, doc, roleOf])
  const solid = legend.modes[0] // the highest mode asked for is drawn solid, the others hatched
  const hatch = legend.modes.length > 1

  const offUs = clockOffsetUs(doc, lr?.clock ?? 0) // the resources' clock, not the span's
  const tk = useMemo(() => ticks(span, 8), [span])
  const fine = tk.step < 1000
  const wall = (tim: number, micros = fine) => (offUs ? fmtWall(tim + offUs, doc.tzOffsetMin, { micros }) : `+${fmtDur(tim - full.base)}`)
  const tickText = (t: number, i: number) => {
    if (!offUs) return i === 0 ? `+${fmtDur(base - full.base)}` : `+${fmtDur(base + t - full.base)}`
    const s = fmtWall(base + t + offUs, doc.tzOffsetMin, { micros: fine })
    return i === 0 ? s : tk.step >= 1e6 ? s.slice(0, 8) : s
  }

  // drag on a strip: the window; a click on one clears it (as the lanes)
  const dragRef = useRef<{ x0: number; x1: number; left: number; width: number } | null>(null)
  const [, repaint] = useState(0)
  const setDrag = (d: typeof dragRef.current) => { dragRef.current = d; repaint((n) => n + 1) }
  const onDown = (e: PointerEvent<HTMLTableCellElement>) => {
    if (e.button !== 0) return
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* synthetic events have no active pointer */ }
    const r = e.currentTarget.getBoundingClientRect()
    setDrag({ x0: e.clientX, x1: e.clientX, left: r.left, width: r.width })
  }
  const onMove = (e: PointerEvent<HTMLTableCellElement>) => { const d = dragRef.current; if (d) setDrag({ ...d, x1: e.clientX }) }
  const onUp = () => {
    const d = dragRef.current
    if (!d) return
    setDrag(null)
    if (Math.abs(d.x1 - d.x0) < 4) { if (store.getState().window) actions.setWindow(null); return }
    const timAt = (x: number) => base + Math.min(1, Math.max(0, (x - d.left) / d.width)) * span
    const a = timAt(Math.min(d.x0, d.x1)), b = timAt(Math.max(d.x0, d.x1))
    actions.setWindow(b - a < span * 0.999 ? { startTim: a, endTim: b } : null)
  }

  if (!source.ready) return <p className="callout">No fact tables (<code>-facts=false</code>): no enqueue waits. Regenerate with facts or open with <code>mtkprof serve -facts=false</code>.</p>
  if (q.error) return <p className="callout">{`The lock queues failed to load: ${q.error}`}</p>
  if (data === null) return <p className="callout">The lock queues need the engine route <code>api/locks/waits</code>, which this engine does not serve: update mtkprof.</p>
  if (!data || !lr) return <p className="muted small"><Shimmer>Loading…</Shimmer></p>
  const where = win ? 'in the window' : state.contexts || state.files ? 'in the selection' : state.events ? 'with the event filter' : 'in this trace'
  if (data.total === 0) return <p className="muted small">{`No enqueue waits ${where}.`}</p>
  if (span <= 0) return <p className="muted small">No time information.</p>

  const w = data
  const queues = lr.resources.filter((r) => r.queue).length
  const drag = dragRef.current
  const dragRect = drag ? { left: Math.max(0, Math.min(drag.x0, drag.x1) - drag.left), width: Math.min(drag.width, Math.abs(drag.x1 - drag.x0)) } : null
  const endLabel = wall(base + span)
  const tickLabels = fitTicks(tk.at.map((t, i) => ({ at: t / span, text: tickText(t, i), t })), endLabel, axisFit.width, axisFit.measure)
  const head = (key: SortKey, label: string, title: string, num = true) => (
    <th className={num ? 'num' : undefined} title={title} aria-sort={ariaSort(sort, key, true)} onClick={() => setSort((s) => toggleSort(s, key, num ? 'end' : 'start'))}>
      <button type="button" className="tbl-sort">{label}</button>
    </th>
  )
  const objName = (obj: number) => (obj > 0 ? objText(objInfo(doc, obj), DEFAULT_NAME_OPTS) : '')

  return (
    <div className={'lq' + (q.loading ? ' stale' : '')}>
      <div className="lane-legend lq-legend" role="list" aria-label="Lock types">
        {legend.types.map(([type, t]) => (
          <span className="k" role="listitem" key={type} title={[...t.events].join('\n')}><i className="swatch" style={{ background: `var(--c-${t.role})` }} />{`${type} · ${roleLabel[t.role]}`}</span>
        ))}
        {hatch && legend.modes.map((m) => (
          <span className="k" role="listitem" key={`m${m}`}><i className={'swatch lq-mode' + (m === solid ? '' : ' hatch')} />{`mode ${m}, ${lockModeName(m)}`}</span>
        ))}
        <span className="dim">
          {`${fmtInt(w.total)} enqueue wait${w.total === 1 ? '' : 's'} ${where}, ${fmtDur(w.us)} · ${fmtInt(lr.resources.length)} resource${lr.resources.length === 1 ? '' : 's'}`}
          {lr.sessions === 1 ? ' · one session: waits only' : ` · ${fmtInt(queues)} with a queue (two or more sessions waiting at once) · ${fmtInt(lr.sessions)} sessions waited`}
          {!hatch && legend.modes.length === 1 ? ` · mode ${solid}, ${lockModeName(solid)}` : ''}
        </span>
      </div>
      {w.partial && (
        <p className="callout">{`The ${fmtInt(w.rows.length)} longest of ${fmtInt(w.total)} enqueue waits: the rows below count only these (${fmtDur(lr.resources.reduce((s, r) => s + r.us, 0))} of ${fmtDur(w.us)}). Set a window for all of a stretch.`}</p>
      )}
      {lr.otherClocks > 0 && (
        <p className="callout">{`${fmtInt(lr.otherClocks)} enqueue wait${lr.otherClocks === 1 ? '' : 's'} on another tim clock left out: their tim values do not compare with these. Select their files to see them.`}</p>
      )}
      <div className="tbl-wrap">
        <div className="lq-scroll">
        <table className="tbl lq-tbl" aria-label="Lock queues">
          <thead>
            <tr>
              {head('res', 'Resource', 'the locked resource: the lock type and its two ids (TX: undo segment.slot.sequence of the transaction that holds the row; TM: the table)', false)}
              <th title="the mode the waiters asked for">Mode</th>
              {head('sessions', 'Sessions', 'sessions that waited for it')}
              {head('waits', 'Waits', 'enqueue waits for it')}
              {head('us', 'Total', 'time waited, all sessions')}
              {head('longest', 'Longest', 'the longest single wait')}
              {head('drain', 'Drain', 'from the first release to the last, of the last group of waits that overlap: how long the queue took to empty')}
              <th title="the waiters were released in the order they arrived (of the last group of waits that overlap)">In order</th>
              <th className="grow lq-axis-cell">
                <div className="lanes-axis" ref={axisFit.ref} style={{ height: AXIS_H }}>
                  {tickLabels.map((t) => <span key={t.t} style={{ left: `${(100 * t.t) / span}%` }} className={t.t === 0 ? 'first' : undefined}>{t.text}</span>)}
                  <span className="last">{endLabel}</span>
                </div>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const isOpen = open === r.key
              const strip = strips.get(r.key)
              const obj = objName(r.obj)
              const [n1, n2] = lockIdNames(r.type, doc.events[r.waits[0].event])
              return (
                <Fragment key={r.key}>
                  <tr className={isOpen ? 'lq-open' : undefined}>
                    <td className="lq-res">
                      <button type="button" className="lq-toggle" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : r.key)}
                        title={`${r.type}: ${n1} = ${fmtInt(r.id1)}, ${n2} = ${fmtInt(r.id2)}\n${isOpen ? 'close' : r.queue ? 'open its staircase' : 'open its waits'}`}>
                        <i aria-hidden="true">{isOpen ? '▾' : '▸'}</i><span className="mono">{r.label}</span>
                      </button>
                      {obj && r.type !== 'TM' && <span className="obj dim" title="the object the wait lines name (obj#): for a row lock, the table of the row">{obj}</span>}
                    </td>
                    <td>{r.modes.map(lockModeName).join(', ')}</td>
                    <td className="num">{fmtInt(r.sessions)}</td>
                    <td className="num">{fmtInt(r.waits.length)}</td>
                    <td className="num">{fmtDur(r.us)}</td>
                    <td className="num">{fmtDur(r.longest)}</td>
                    <td className="num">{r.drainUs >= 0 ? fmtDur(r.drainUs) : <span className="dim">–</span>}</td>
                    <td>{r.inOrder === null ? <span className="dim">–</span> : r.inOrder ? 'yes' : 'no'}</td>
                    <td className="lq-fig" style={{ backgroundSize: `${(100 * tk.step) / span}% 100%` }}
                      onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => setDrag(null)}>
                      {strip && axisFit.width > 0 && (
                        <svg className="lq-strip" height={ROW_H} viewBox={`0 0 ${axisFit.width} ${ROW_H}`} preserveAspectRatio="none" role="img"
                          aria-label={`${r.label}: ${r.waits.length} wait${r.waits.length === 1 ? '' : 's'} of ${r.sessions} session${r.sessions === 1 ? '' : 's'}`}>
                          <title>{`${r.label}: ${fmtInt(r.waits.length)} wait${r.waits.length === 1 ? '' : 's'} of ${fmtInt(r.sessions)} session${r.sessions === 1 ? '' : 's'}, ${fmtDur(r.us)}\n${wall(r.from, true)} to ${wall(r.to, true)}\ndrag: set window`}</title>
                          {strip.bars.map((b, i) => (
                            <rect key={i} x={b.x} y={b.y} width={b.w} height={b.h} className={hatch && b.mode !== solid ? 'hatch' : undefined} style={{ color: `var(--c-${roleOf(r.waits[0].event)})` }} />
                          ))}
                        </svg>
                      )}
                      {dragRect && dragRect.width > 3 && <div className="brush dragging" style={dragRect} />}
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="lq-detail">
                      <td colSpan={9}><Stairs doc={doc} r={r} role={roleOf(r.waits[0].event)} hatch={hatch} solid={solid} wall={(t) => wall(t, true)} /></td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
        </div>
        {sorted.length > rows.length && (
          <div className="tbl-foot">
            {`${fmtInt(rows.length)} of ${fmtInt(sorted.length)} resources · `}
            <button type="button" className="link" onClick={() => setShown((n) => n + PAGE)}>{`show ${fmtInt(Math.min(PAGE, sorted.length - rows.length))} more`}</button>
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * Opens a trace line as `LineRef` does (the drawer, or the Trace tab of an engine session; Shift the other one), for a mark that
 * has no text of its own; null where no server can show the line (the standalone report).
 */
function useLineOpener(): ((line: number, file: number, shift: boolean) => void) | null {
  const actions = useActions()
  const available = useStore((s) => s.linesAvailable)
  const tab = useStore((s) => s.linesApi && !!s.doc?.slice)
  const toTab = useStore((s) => s.lineRefTarget === 'view')
  if (!available && !tab) return null
  return (line, file, shift) => { if (tab && (toTab !== shift || !available)) actions.openLinesAt(file, line); else actions.openLines(line, file) }
}

/** A tick of a staircase's axis with its unit: these axes are short and carry no "0 s" to read the bare seconds from. */
const unitLabel = (us: number, step: number) => tickLabel(us, step) + (step >= 100_000 && step < 60e6 ? ' s' : '')
const offsetText = (us: number, step: number) => (us === 0 ? '0' : `${us < 0 ? '−' : '+'}${unitLabel(Math.abs(us), step)}`)

/**
 * One resource opened: the staircase of one group of its waits that overlap (the last one first: the one the row's Drain and
 * In order describe). Left, the group's own range, a bar per waiter by arrival; right, the same bars' ends on an axis around the
 * releases, each with its gap to the release before it. Over both, the commits and rollbacks of the sessions that do not wait
 * here.
 */
function Stairs({ doc, r, role, hatch, solid, wall }: { doc: TraceDoc; r: LockResource; role: Role; hatch: boolean; solid: number; wall: (tim: number) => string }) {
  const openLine = useLineOpener()
  const [pick, setPick] = useState(r.groups.length - 1)
  const gi = Math.min(pick, r.groups.length - 1)
  const g: LockGroup = r.groups[gi]
  const st = useMemo(() => staircase(r, g, doc), [r, g, doc])
  const xt = useMemo(() => offsetTicks(st.from, st.to, st.from, 5), [st])
  const release0 = st.release0
  const zt = useMemo(() => offsetTicks(st.zFrom, st.zTo, release0, 4), [st, release0])
  const who = (ctx: ID) => { const c = doc.contexts[ctx]; return c ? sessionLabel(c) : '–' }
  const whoTitle = (ctx: ID) => {
    const c = doc.contexts[ctx], f = doc.file.files?.[doc.fileOfCtx(ctx)]
    return c ? [c.clientId && `client id ${c.clientId}`, c.module && `module ${c.module}`, c.action && `action ${c.action}`, f && f.name].filter(Boolean).join(' · ') : ''
  }
  const color = `var(--c-${role})`
  const fromFirst = (t: StairTick) => (t.fromFirstUs === 0 ? 'at the first release' : `${fmtDur(Math.abs(t.fromFirstUs))} ${t.fromFirstUs < 0 ? 'before' : 'after'} the first release`)
  // the candidates in words (a tick alone says who and when only on hover): the nearest the first release, all on request
  const [allTicks, setAllTicks] = useState(false)
  const listed = useMemo(() => (allTicks || st.ticks.length <= TICKS_LISTED ? st.ticks
    : [...st.ticks].sort((a, b) => Math.abs(a.fromFirstUs) - Math.abs(b.fromFirstUs)).slice(0, TICKS_LISTED).sort((a, b) => a.tim - b.tim || a.line - b.line)), [st, allTicks])
  const onX = st.ticks.filter((t) => t.x !== null), onZ = st.ticks.filter((t) => t.z !== null)
  const tick = (t: StairTick, at: number, labelled: boolean) => {
    const what = `${t.rollback ? 'rollback' : 'commit'} of ${who(t.ctx)}`
    const title = `${what} at ${wall(t.tim)}\n${fromFirst(t)}\nline ${fmtInt(t.line)}${openLine ? ': view the trace line' : ''}`
    const name = labelled && t.label && <span className={at > 0.7 ? 'left' : undefined}>{`${who(t.ctx)}${t.rollback ? ' rollback' : ''}`}</span>
    const cls = 'lq-tick' + (t.rollback ? ' rb' : '')
    return openLine
      ? <button key={`${t.ctx}:${t.line}`} type="button" className={cls} style={{ left: `${100 * at}%` }} title={title} aria-label={`${what}, line ${t.line}`}
        onClick={(e) => openLine(t.line, doc.fileOfCtx(t.ctx), e.shiftKey)}>{name}</button>
      : <span key={`${t.ctx}:${t.line}`} className={cls} style={{ left: `${100 * at}%` }} title={title} role="img" aria-label={`${what}, line ${t.line}`}>{name}</span>
  }
  return (
    <div className="lq-stairs">
      <div className="lq-stairs-head">
        <b className="mono">{r.label}</b>
        <span>
          {st.n === 1
            ? `one wait of ${fmtDur(g.us)}, from ${wall(st.from)}`
            : `${fmtInt(st.n)} waits of ${fmtInt(g.sessions)} session${g.sessions === 1 ? '' : 's'}, ${fmtDur(g.us)} · arrivals over ${fmtDur(st.arrivalsUs)} from ${wall(st.from)}`
              + (st.inOrder === null ? ' · one session: no queue' : ` · released within ${fmtDur(st.drainUs)}, ${st.inOrder ? 'in the order of arrival' : 'not in the order of arrival'}`)}
        </span>
        {r.groups.length > 1 && (
          <span className="lq-step" role="group" aria-label="Groups of waits that overlap">
            <button type="button" disabled={gi === 0} onClick={() => setPick(gi - 1)} aria-label="the group before">‹</button>
            <span>{`group ${gi + 1} of ${fmtInt(r.groups.length)}`}</span>
            <button type="button" disabled={gi === r.groups.length - 1} onClick={() => setPick(gi + 1)} aria-label="the group after">›</button>
          </span>
        )}
      </div>
      <table className="lq-stair">
        <thead>
          <tr>
            <th>Session</th><th>Statement</th><th className="num">Waited</th><th className="num">Line</th>
            <th className="lq-plot-h"><div className="lq-ax">
              <i>from the first arrival</i>
              {xt.ticks.map((t) => <span key={t.us} style={{ left: `${100 * t.at}%` }} className={t.at < 0.02 ? 'first' : undefined}>{t.us === 0 ? '0' : unitLabel(t.us, xt.step)}</span>)}
            </div></th>
            <th className="lq-plot-h"><div className="lq-ax">
              <i>{st.n > 1 ? 'around the releases, from the first' : 'around the release'}</i>
              {zt.ticks.map((t) => <span key={t.us} style={{ left: `${100 * t.at}%` }}>{offsetText(t.us, zt.step)}</span>)}
            </div></th>
            <th className="num" title="from the release before it to this one, in the order of the releases">After the one before</th>
          </tr>
        </thead>
        <tbody>
          <tr className="lq-cand">
            <td colSpan={4}>{st.ticksTotal === 0
              ? <span className="dim">no commit or rollback of another session in this range</span>
              : <>{`commits and rollbacks of other sessions: ${fmtInt(st.ticksTotal)}`}{st.ticksTotal > st.ticks.length && <span className="dim">{` (the ${fmtInt(st.ticks.length)} nearest the releases drawn)`}</span>}</>}
            </td>
            <td className="lq-plot">{onX.map((t) => tick(t, t.x!, false))}</td>
            <td className="lq-plot z">{onZ.map((t) => tick(t, t.z!, true))}</td>
            <td />
          </tr>
          {st.bars.map((b, i) => {
            const x = b.wait
            const cls = 'lq-bar' + (hatch && x.mode !== solid ? ' hatch' : '')
            return (
              <tr key={i}>
                <td className="mono" title={whoTitle(x.ctx)}>{who(x.ctx)}</td>
                <td>{x.stmt >= 0 && doc.statements[x.stmt] ? <StmtLink doc={doc} id={x.stmt} /> : <span className="dim">–</span>}</td>
                <td className="num">{fmtDur(x.ela)}</td>
                <td className="num"><LineRef line={x.line} file={doc.fileOfCtx(x.ctx)} bare /></td>
                <td className="lq-plot" title={`${who(x.ctx)} waited ${fmtDur(x.ela)}\nfrom ${wall(x.tim - x.ela)} to ${wall(x.tim)}\nmode ${x.mode}, ${lockModeName(x.mode)} · ${doc.events[x.event]?.name ?? ''}`}>
                  <i className={cls} style={{ left: `${100 * b.x0}%`, width: `${100 * (b.x1 - b.x0)}%`, color }} />
                </td>
                <td className="lq-plot z" title={`${who(x.ctx)} released at ${wall(x.tim)}${b.gapUs >= 0 ? `\n${fmtDur(b.gapUs)} after the release before it` : st.n > 1 ? '\nthe first release' : ''}`}>
                  {b.z0 !== null && b.z1 !== null && <>
                    <i className={cls + ' tail'} style={{ left: `${100 * b.z0}%`, width: `${100 * (b.z1 - b.z0)}%`, color }} />
                    <i className="lq-rel" style={{ left: `${100 * b.z1}%`, color }} />
                  </>}
                </td>
                <td className="lq-gapcol">{b.gapUs >= 0 ? `+${fmtDur(b.gapUs)}` : st.n > 1 ? 'first' : <span className="dim">–</span>}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {st.n > st.bars.length && <p className="muted small">{`The first ${fmtInt(st.bars.length)} of ${fmtInt(st.n)} waits by arrival.`}</p>}
      {st.ticks.length > 0 && (
        <div className="lq-cands">
          <span className="dim">{`Commits and rollbacks of other sessions${listed.length < st.ticksTotal ? ` (the ${fmtInt(listed.length)} nearest ${allTicks ? 'a release' : 'the first release'} of ${fmtInt(st.ticksTotal)})` : ''}:`}</span>
          <ul>
            {listed.map((t) => (
              <li key={`${t.ctx}:${t.line}`}>
                <span className="mono" title={whoTitle(t.ctx)}>{who(t.ctx)}</span>{` ${t.rollback ? 'rollback' : 'commit'} at ${wall(t.tim)}, ${fromFirst(t)} · line `}
                <LineRef line={t.line} file={doc.fileOfCtx(t.ctx)} bare />
              </li>
            ))}
          </ul>
          {st.ticks.length > TICKS_LISTED && (
            <button type="button" className="link" aria-expanded={allTicks} onClick={() => setAllTicks((v) => !v)}>
              {allTicks ? `show the ${fmtInt(TICKS_LISTED)} nearest the first release` : `show ${st.ticks.length < st.ticksTotal ? `the ${fmtInt(st.ticks.length)} drawn` : `all ${fmtInt(st.ticks.length)}`}`}
            </button>
          )}
        </div>
      )}
      <p className="lq-caption">
        The trace records who waited and when, not who held the lock: no holder is named here. A commit or rollback of another session
        just before the first release is a candidate, no more. The time from such a commit to a release is the lock’s hand-off plus the
        waiter’s wake-up, which the trace cannot tell apart.
      </p>
    </div>
  )
}
