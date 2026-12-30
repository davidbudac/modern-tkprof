import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import type { TraceDoc } from '../data/doc'
import type { ID } from '../data/types'
import type { Scope } from '../state/store'
import { sourceOf, useSourceQuery } from '../data/source'
import { scopeKey, useAxis } from '../data/scopedstmts'
import { sessionsOf } from '../data/response'
import { useStoreApi } from '../state/session'
import { usePersisted } from '../state/persist'
import { useThemeTick } from '../components/useThemeTick'
import { usePopover } from '../components/usePopover'
import type { PopAnchor } from '../components/popoverPlace'
import { cssColor, resolveVar, roleLabel, roleOfClass, type Role } from '../components/colors'
import { LineRef } from '../components/LineRef'
import { Shimmer } from '../components/motion'
import { fmtDur, fmtInt, fmtWall } from '../data/format'
import { ticks, tickLabel, tickUnit } from '../data/scale'
import { logX } from '../data/logscale'
import {
  clockWallOffset, components, drawnNote, hitDot, sampleNote, swarmBrush, swarmBrushPx, swarmColumnX, swarmLayout, swarmNegative, swarmOrder, swarmPicks, swarmPitch, swarmRange, swarmRoles, swarmStats, swarmTimeLayout, unaccounted,
  type ExecSwarm, type ExecSwarmRow, type SwarmDot,
} from '../data/swarm'
import '../styles/swarm.css'

// The Swarm of a statement (docs/DESIGN.md § Swarm): every execution a dot on a log axis of its elapsed time, coloured by the
// largest of its CPU, its waits per class and what neither accounts for. The numbers and the layout are data/swarm.ts's; this
// draws them (the dots on a canvas, the axis and what is selected on an SVG over it) and says what the pointer and the keys do.

type SwarmMode = 'dist' | 'time'

/** The tallest column of the distribution and the plot of Over time, px. */
const MAX_STACK = 200
const TIME_H = 200
/** Around the distribution: half a tick label at each side, the counts over the bars, the median and p95 marks, the axis with the counts per decade. */
const PAD = 24
const TOP = 18
const MARKS = 16
const AXIS = 32
/** Around Over time: the elapsed labels at the left, the time labels under it. */
const Y_AXIS = 58
const T_TOP = 10
const T_AXIS = 22
/** A pointer that moved this far with the button down drags a range; under it, it clicked. */
const DRAG_PX = 4

export const swarmKey = (r: Pick<ExecSwarmRow, 'cursor' | 'execNo'>): string => `${r.cursor}:${r.execNo}`

export interface SwarmProps {
  doc: TraceDoc
  id: ID
  scope: Scope
  /** the open execution and the ones picked for A | B, as `swarmKey` (the list's selection) */
  selKey: string | null
  picked: readonly string[]
  onSelect(row: ExecSwarmRow | null): void
  onPick(row: ExecSwarmRow): void
}

/** The executions of statement `id` in `scope` as a swarm; the states with nothing to draw are written. */
export function Swarm(p: SwarmProps) {
  const { doc, id, scope } = p
  const source = sourceOf(doc)
  // the event filter does not narrow the swarm (an execution is drawn whole), so it is not part of the question
  const q = useSourceQuery(source, `swarm:${id}:${scopeKey({ ...scope, events: null })}`, (signal) => source.execSwarm(id, scope, signal), `swarm:${id}`)
  if (!source.ready) return <p className="callout">No fact tables (<code>-facts=false</code>): no executions to draw. Regenerate with facts or open with <code>mtkprof serve -facts=false</code>.</p>
  if (q.error) return <p className="callout">Swarm: {q.error}</p>
  if (q.data === undefined) return <p className="small muted"><Shimmer>Swarm: loading…</Shimmer></p>
  if (q.data === null) return <p className="callout">Swarm is not available: the engine that serves this trace is older than the view. The list shows its executions.</p>
  if (q.data.total === 0) return <p className="small muted" role="status">No executions of this statement in the selection.</p>
  return <Figure {...p} s={q.data} loading={q.loading} />
}

/** The width of an element, followed. */
function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null)
  const [w, setW] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(Math.floor(el.clientWidth)))
    ro.observe(el)
    setW(Math.floor(el.clientWidth))
    return () => ro.disconnect()
  }, [])
  return [ref, w]
}

const exact = (us: number): string => `${fmtInt(us)} µs`
const plural = (n: number, one: string): string => `${fmtInt(n)} ${one}${n === 1 ? '' : 's'}`
const pct = (share: number): string => `${(100 * share).toFixed(1)} %`

function Figure({ doc, s, scope, selKey, picked, onSelect, onPick, loading }: SwarmProps & { s: ExecSwarm; loading: boolean }) {
  const [mode, setMode] = usePersisted<SwarmMode>('mtkprof.swarm.mode', 'dist')
  const [box, width] = useWidth<HTMLDivElement>()
  const theme = useThemeTick()
  const axis = useAxis(doc)
  const store = useStoreApi()
  const canvas = useRef<HTMLCanvasElement>(null)
  const by = mode === 'dist' ? 'e' : 'time'

  const { roles, legend } = useMemo(() => swarmRoles(s, (ev) => { const e = doc.events[ev]; return roleOfClass(e?.class ?? '', e?.idle ?? false) }), [s, doc])
  const stats = useMemo(() => swarmStats(s), [s])
  const negative = useMemo(() => swarmNegative(s), [s])
  const hard = useMemo(() => s.rows.reduce((n, r) => n + (r.mis > 0 ? 1 : 0), 0), [s])
  const indexOf = useMemo(() => new Map(s.rows.map((r, i) => [swarmKey(r), i])), [s])

  // ---- the layout: the stack and its axis, or the plot of Over time
  const padL = mode === 'dist' ? PAD : Y_AXIS, padT = mode === 'dist' ? TOP : T_TOP
  const plotW = Math.max(0, width - padL - PAD)
  const dist = useMemo(() => (mode === 'dist' && plotW > 0 ? swarmLayout(s, { width: plotW, maxHeight: MAX_STACK }, roles) : null), [mode, plotW, s, roles])
  const base = scope.window ? scope.window.startTim : axis.base
  const span = scope.window ? scope.window.endTim - scope.window.startTim : axis.span
  const files = doc.file.files ?? []
  const clockOf = (ctx: ID) => files[doc.fileOfCtx(ctx)]?.clock ?? 0
  const time = useMemo(() => {
    if (mode !== 'time' || plotW <= 0) return null
    const { of } = sessionsOf(doc)
    return swarmTimeLayout(s, { width: plotW, height: TIME_H, r: 2, base, span }, clockOf, roles, (ctx) => of[ctx] ?? ctx)
  }, [mode, plotW, s, roles, doc, base, span]) // eslint-disable-line react-hooks/exhaustive-deps
  // Over time: a range and the keys are about the plotted clock's executions only
  const shown = time ? time.plotted : null
  // the wall clock of a tim: its own clock's offset (a set's second clock has another than the document's); 0 = unknown
  const wallOffset = (clock: number) => clockWallOffset(files, clock, clock === 0 ? doc.wallOffsetUs : 0)
  const dots: SwarmDot[] = dist?.dots ?? time?.dots ?? []
  const dotOf = useMemo(() => new Map(dots.map((d) => [d.i, d])), [dots])
  const stackH = dist ? Math.max(dist.height, 28) : TIME_H
  const off = dist ? (stackH - dist.height) / 2 : 0 // a short stack sits in the middle of its band
  const plotH = stackH
  const height = padT + plotH + (mode === 'dist' ? MARKS + AXIS : T_AXIS)
  const ax = useMemo(() => ({ lo: dist?.lo ?? time?.lo ?? 1, hi: dist?.hi ?? time?.hi ?? 10, base: time?.base ?? base, span: time?.span ?? span }), [dist, time, base, span])

  // where a row is in the plot: its dot, or (a row of a bar) its place on the axis at the centre line
  const placeOf = (i: number): { x: number; y: number; r: number; dot: boolean } | null => {
    const d = dotOf.get(i)
    if (d) return { x: d.x, y: d.y + off, r: d.r, dot: true }
    if (!dist) return null // Over time: a row of another clock is not drawn
    const x = swarmColumnX(s, dist, plotW, i)
    return x === null ? null : { x, y: stackH / 2, r: dist.r, dot: false }
  }

  // ---- the dots
  useEffect(() => {
    const cv = canvas.current
    if (!cv || width <= 0) return
    const dpr = window.devicePixelRatio || 1
    cv.width = Math.round(width * dpr)
    cv.height = Math.round(height * dpr)
    const g = cv.getContext('2d')
    if (!g) return
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, width, height)
    g.translate(padL, padT + off)
    const color = new Map<Role, string>()
    const colorOf = (r: Role) => { let c = color.get(r); if (!c) { c = cssColor(r); color.set(r, c) } return c }
    const edge = resolveVar('--ink-3'), ink = resolveVar('--ink')
    for (const b of dist?.overflow ?? []) {
      let y = b.y
      for (const part of b.parts) {
        const h = (b.h * part.n) / b.n
        g.fillStyle = colorOf(part.role)
        g.fillRect(b.x - b.w / 2, y, b.w, h)
        y += h
      }
    }
    const byRole = new Map<Role, SwarmDot[]>()
    for (const d of dots) { const a = byRole.get(d.role); if (a) a.push(d); else byRole.set(d.role, [d]) }
    for (const [role, ds] of byRole) {
      g.beginPath()
      for (const d of ds) { g.moveTo(d.x + d.r, d.y); g.arc(d.x, d.y, d.r, 0, 2 * Math.PI) }
      g.fillStyle = colorOf(role)
      g.fill()
      if (role === 'unaccounted') { g.strokeStyle = edge; g.lineWidth = 1; g.stroke() } // the token is near the surface's: an edge keeps the dot in sight
    }
    // a hard parse: a ring around the dot
    g.beginPath()
    for (const d of dots) if (s.rows[d.i].mis > 0) { g.moveTo(d.x + d.r + 2, d.y); g.arc(d.x, d.y, d.r + 2, 0, 2 * Math.PI) }
    g.strokeStyle = ink
    g.lineWidth = 1
    g.stroke()
  }, [dots, dist, s, width, height, padL, padT, off, theme])

  // ---- the range, the pointer and the keys
  const [range, setRange] = useState<{ by: 'e' | 'time'; from: number; to: number } | null>(null)
  const [drag, setDrag] = useState<{ x0: number; x1: number } | null>(null)
  // the hovered and the pinned row are indexes into one answer's rows: `of` says which, so one kept over a refresh is not read in the next answer's rows
  const [hoverAt, setHover] = useState<{ of: ExecSwarm; i: number; x: number; y: number } | null>(null)
  const [pinAt, setPin] = useState<{ of: ExecSwarm; i: number; anchor: PopAnchor } | null>(null)
  const hover = hoverAt && hoverAt.of === s && s.rows[hoverAt.i] ? hoverAt : null
  const pin = pinAt && pinAt.of === s && s.rows[pinAt.i] ? pinAt : null
  const down = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  useEffect(() => { setRange(null); setDrag(null); setHover(null); setPin(null) }, [mode])
  useEffect(() => { setHover(null); setPin(null) }, [s])
  const live = range && range.by === by ? range : null
  const inRange = useMemo(() => (live ? swarmRange(s, live.by, live.from, live.to, shown) : null), [s, live, shown])

  // Esc: the range first, then the open execution; before the shell's chain, and not under the line viewer (the popover takes its own)
  const escapes = !!live || selKey !== null
  useEffect(() => {
    if (!escapes) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || store.getState().lineViewer) return
      e.stopPropagation()
      if (live) setRange(null); else onSelect(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }) // eslint-disable-line react-hooks/exhaustive-deps

  const local = (e: ReactPointerEvent<SVGSVGElement>) => { const r = e.currentTarget.getBoundingClientRect(); return { x: e.clientX - r.left - padL, y: e.clientY - r.top - padT } }
  const anchorOf = (el: Element, i: number): PopAnchor | null => {
    const at = placeOf(i)
    if (!at) return null
    const r = el.getBoundingClientRect()
    const x = r.left + padL + at.x, y = r.top + padT + at.y
    return { x, y, rect: { left: x + at.r + 6, top: y - at.r - 4, bottom: y + at.r + 4 } }
  }
  const onDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return
    down.current = { ...local(e), moved: false }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const onMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const at = local(e), d = down.current
    if (d) {
      if (!d.moved && Math.abs(at.x - d.x) < DRAG_PX) return
      d.moved = true
      setHover(null)
      setDrag({ x0: Math.max(0, Math.min(plotW, d.x)), x1: Math.max(0, Math.min(plotW, at.x)) })
      return
    }
    const k = hitDot(dots, at.x, at.y - off)
    setHover(k < 0 ? null : { of: s, i: dots[k].i, x: e.clientX, y: e.clientY })
  }
  const onUp = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = down.current
    down.current = null
    if (!d) return
    const at = local(e)
    if (d.moved) {
      setDrag(null)
      const x0 = Math.max(0, Math.min(plotW, d.x)), x1 = Math.max(0, Math.min(plotW, at.x))
      if (Math.abs(x1 - x0) >= 1) setRange({ by, ...swarmBrush(by, ax, plotW, x0, x1) })
      return
    }
    const k = hitDot(dots, at.x, at.y - off)
    if (k >= 0) {
      const i = dots[k].i
      if (e.shiftKey) {
        for (const k of swarmPicks(picked, selKey, swarmKey(s.rows[i]))) { const at = indexOf.get(k); if (at !== undefined) onPick(s.rows[at]) }
        return
      }
      onSelect(s.rows[i])
      const anchor = anchorOf(e.currentTarget, i)
      if (anchor) setPin({ of: s, i, anchor })
      return
    }
    // a bar: the range of its column (its rows have no dot to click); anywhere else: no range
    const bar = dist && at.y >= 0 && at.y <= stackH ? dist.overflow.find((b) => Math.abs(at.x - b.x) <= swarmPitch(dist.r) / 2) : undefined
    setRange(bar ? { by: 'e', from: bar.fromUs, to: bar.toUs } : null)
  }
  const order = useMemo(() => swarmOrder(s, by, shown), [s, by, shown])
  const selected = selKey !== null ? indexOf.get(selKey) ?? -1 : -1
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault()
      const at = order.indexOf(selected), step = e.key === 'ArrowRight' ? 1 : -1
      const next = at < 0 ? (step > 0 ? 0 : order.length - 1) : Math.max(0, Math.min(order.length - 1, at + step))
      if (order[next] !== undefined) onSelect(s.rows[order[next]])
    } else if ((e.key === 'Enter' || e.key === ' ') && selected >= 0) {
      e.preventDefault()
      const el = e.currentTarget.querySelector('svg')
      const anchor = el && anchorOf(el, selected)
      if (anchor) setPin({ of: s, i: selected, anchor })
    }
  }

  // ---- what the SVG writes
  const rangePx = drag ?? (live ? swarmBrushPx(by, ax, plotW, live) : null)
  const rangeText = (r: { from: number; to: number }) => (by === 'e'
    ? `${r.from <= 0 ? 'the fastest' : fmtDur(r.from)} to ${r.to === Infinity ? 'the slowest' : fmtDur(r.to)}`
    : `+${fmtDur(Math.max(0, (r.from === -Infinity ? ax.base : r.from) - ax.base))} to +${fmtDur((r.to === Infinity ? ax.base + ax.span : r.to) - ax.base)}`)
  const rings = [
    ...(selected >= 0 ? [{ i: selected, label: '', cls: 'sel' }] : []),
    ...picked.map((k, n) => ({ i: indexOf.get(k) ?? -1, label: n === 0 ? 'A' : 'B', cls: 'pick' })),
    ...(hover ? [{ i: hover.i, label: '', cls: 'hover' }] : []),
  ].map((r) => ({ ...r, at: r.i >= 0 ? placeOf(r.i) : null })).filter((r) => r.at)
  const tk = useMemo(() => ticks(ax.span, Math.max(3, Math.min(8, Math.floor(plotW / 90)))), [ax.span, plotW])
  const sample = sampleNote(s)
  const drawn = drawnNote(s) // the legend's counts are of the rows that came: said when they are a sample
  const timeWall = time ? wallOffset(time.clock) : 0
  const label = `Swarm of ${plural(stats.n, 'execution')}: ${mode === 'dist' ? 'the distribution of their elapsed time' : 'their elapsed time over time'}. Median ${fmtDur(stats.median)}, 95th percentile ${fmtDur(stats.p95)}, slowest ${fmtDur(stats.max)}.`

  return (
    <div className="swm" data-loading={loading || undefined}>
      <div className="swm-head">
        <p className="swm-stats small" aria-label="Swarm figures">
          <span><b>{fmtInt(stats.n)}</b> execution{stats.n === 1 ? '' : 's'}</span>
          <span title={exact(stats.sumE)}>elapsed <b>{fmtDur(stats.sumE)}</b></span>
          <span title={exact(stats.min)}>min <b>{fmtDur(stats.min)}</b></span>
          <span title={exact(stats.median)}>median <b>{fmtDur(stats.median)}</b></span>
          <span title={exact(stats.p95)}>p95 <b>{fmtDur(stats.p95)}</b></span>
          <span title={exact(stats.max)}>max <b>{fmtDur(stats.max)}</b></span>
          <span title={`the ${plural(stats.tailN, 'slowest execution')}: ${exact(s.tailE)} of ${exact(stats.sumE)}`}>the slowest 5 % ({fmtInt(stats.tailN)}) hold <b>{pct(stats.tailShare)}</b> of the elapsed</span>
        </p>
        <span className="seg" role="group" aria-label="Swarm mode">
          <button type="button" aria-pressed={mode === 'dist'} onClick={() => setMode('dist')} title="every execution at its elapsed time, stacked where they are many">Distribution</button>
          <button type="button" aria-pressed={mode === 'time'} onClick={() => setMode('time')} title="every execution at its start, the elapsed time upwards">Over time</button>
        </span>
      </div>
      <ul className="swm-legend small" aria-label="Colour: the largest component of an execution">
        <li className="swm-legend-h muted">Largest component{drawn ? `, ${drawn}` : ''}</li>
        {legend.map((l) => (
          <li key={l.role}>
            <span className={`swatch swm-swatch ${l.role}`} style={{ background: `var(--c-${l.role})` }} aria-hidden="true" />
            {roleLabel[l.role]} <b>{fmtInt(l.n)}</b>
            {l.event >= 0 && <span className="muted" title={`the largest wait event of ${fmtInt(l.eventN)} of these ${fmtInt(l.n)}`}> {doc.events[l.event]?.name}{l.eventN < l.n ? ` (${fmtInt(l.eventN)})` : ''}</span>}
          </li>
        ))}
        {hard > 0 && <li><span className="swm-ring" aria-hidden="true" />hard parse <b>{fmtInt(hard)}</b>{drawn && <span className="muted"> {drawn}</span>}</li>}
      </ul>
      <div className="swm-plot" ref={box} style={{ blockSize: height }} tabIndex={0} role="group" aria-label={label} onKeyDown={onKeyDown}>
        <canvas ref={canvas} style={{ inlineSize: width, blockSize: height }} aria-hidden="true" />
        <svg width={width} height={height} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerLeave={() => { if (!down.current) setHover(null) }}
          onPointerCancel={() => { down.current = null; setDrag(null) }}>
          <g transform={`translate(${padL},${padT})`}>
            {rangePx && <rect className="swm-brush" x={Math.min(rangePx.x0, rangePx.x1)} y={-4} width={Math.abs(rangePx.x1 - rangePx.x0)} height={plotH + 8} />}
            {dist && <>
              {dist.counts.map((c) => <text key={c.x} className="swm-count" x={c.x} y={off - 5} textAnchor="middle">{fmtInt(c.n)}</text>)}
              <Marks width={plotW} y={stackH} lo={dist.lo} hi={dist.hi} median={stats.median} p95={stats.p95} />
              <g transform={`translate(0,${stackH + MARKS})`}>
                <line className="swm-axis" x1={0} x2={plotW} y1={0.5} y2={0.5} />
                {dist.ticks.map((t) => <line key={t.us} className="swm-axis" x1={t.x} x2={t.x} y1={0} y2={t.major ? 5 : 3} />)}
                {labelled(dist.ticks).map((t) => <text key={t.us} className="swm-tick" x={t.x} y={16} textAnchor="middle">{t.label}</text>)}
                {stats.decades.map((d) => {
                  const x0 = logX(d.fromUs, dist.lo, dist.hi, plotW), x1 = logX(d.toUs, dist.lo, dist.hi, plotW)
                  return x1 - x0 < 24 ? null : <text key={d.fromUs} className="swm-decade" x={(x0 + x1) / 2} y={29} textAnchor="middle"><title>{`${fmtInt(d.n)} of ${fmtInt(stats.n)} executions took ${fmtDur(d.fromUs)} or more and under ${fmtDur(d.toUs)}`}</title>{fmtInt(d.n)}</text>
                })}
              </g>
            </>}
            {time && <>
              {time.ticks.filter((t) => t.major).map((t) => <g key={t.us}><line className="swm-grid" x1={0} x2={plotW} y1={t.y} y2={t.y} /><text className="swm-tick" x={-8} y={t.y + 3.5} textAnchor="end">{t.label}</text></g>)}
              {[{ us: stats.median, name: 'median' }, { us: stats.p95, name: 'p95' }].map((m) => {
                const y = TIME_H - logX(m.us, time.lo, time.hi, TIME_H)
                return <g key={m.name}><line className="swm-mark" x1={0} x2={plotW} y1={y} y2={y} /><text className="swm-mark-l" x={plotW - 2} y={y - 3} textAnchor="end">{m.name}</text></g>
              })}
              <g transform={`translate(0,${TIME_H})`}>
                <line className="swm-axis" x1={0} x2={plotW} y1={0.5} y2={0.5} />
                {tk.at.map((t, k) => { const x = (t / Math.max(1, ax.span)) * plotW; return <g key={t}><line className="swm-axis" x1={x} x2={x} y1={0} y2={4} /><text className="swm-tick" x={x} y={16} textAnchor={k === 0 ? 'start' : 'middle'}>{k === 0 ? `+0 ${tickUnit(tk.step)}` : tickLabel(t, tk.step)}</text></g> })}
              </g>
            </>}
            {rings.map((r, k) => (
              <g key={k} className={`swm-sel ${r.cls}${r.at!.dot ? '' : ' in-bar'}`}>
                <circle cx={r.at!.x} cy={r.at!.y} r={r.at!.r + 3} />
                {r.label && <text x={r.at!.x} y={r.at!.y - r.at!.r - 6} textAnchor="middle">{r.label}</text>}
              </g>
            ))}
          </g>
        </svg>
      </div>
      {mode === 'dist' && <p className="swm-cap small muted">Elapsed time of an execution, log scale. Under the axis: the executions in each decade{s.step > 1 ? ', all of them counted' : ''}.{dist && dist.overflow.length > 0 ? ' Where a column of dots would be taller than the figure it is a bar with its count; click it for its executions.' : ''}</p>}
      {mode === 'time' && <p className="swm-cap small muted">Start of an execution{timeWall ? ` (from ${fmtWall(ax.base + timeWall, doc.tzOffsetMin)})` : ''}, the elapsed time upwards on a log scale.</p>}
      {live && inRange && (
        <p className="swm-range small" role="status">
          <span>Range <b>{rangeText(live)}</b>: <b>{plural(inRange.n, 'execution')}</b>{s.step > 1 ? ' of those shown' : ''}, <b title={exact(inRange.sumE)}>{fmtDur(inRange.sumE)}</b>, <b>{pct(inRange.share)}</b> of the statement's elapsed</span>
          <button type="button" className="link" onClick={() => setRange(null)} title="clear the range (Esc)">clear</button>
        </p>
      )}
      {!live && <p className="swm-range small muted">Click a dot for its execution, shift-click two to compare them, drag for a range. With the figure focused, ← and → step through the executions and Enter shows the open one's figures.</p>}
      {(sample || scope.events || negative > 0 || (time && time.otherClocks > 0)) && (
        <ul className="swm-notes small muted">
          {sample && <li>{fmtInt(s.rows.length)} of {fmtInt(s.total)} executions drawn: {sample}. The figures above are of all of them.</li>}
          {negative > 0 && <li>{plural(negative, 'execution')}{s.step > 1 ? ' of those shown' : ''} {negative === 1 ? 'has' : 'have'} more CPU and wait time than elapsed time (the trace's clocks differ): their unaccounted time is negative and kept so.</li>}
          {scope.events && <li>The event filter is not applied here: an execution is drawn with all its waits.</li>}
          {time && time.otherClocks > 0 && <li>{plural(time.otherClocks, 'execution')} on another tim clock left out: their tim values do not compare with these. Select their files to see them.</li>}
        </ul>
      )}
      {hover && !pin && <HoverTip doc={doc} s={s} i={hover.i} role={roles[hover.i]} x={hover.x} y={hover.y} />}
      {pin && <PinPop doc={doc} s={s} i={pin.i} role={roles[pin.i]} wallOffsetUs={wallOffset(clockOf(s.rows[pin.i].ctx))} anchor={pin.anchor} picked={picked.includes(swarmKey(s.rows[pin.i]))} onPick={() => onPick(s.rows[pin.i])} onClose={() => setPin(null)} />}
    </div>
  )
}

/** The ticks that get a label: the decades, or all of them on an axis too short to have two. */
function labelled<T extends { major: boolean }>(ts: readonly T[]): readonly T[] {
  const major = ts.filter((t) => t.major)
  return major.length >= 2 ? major : ts
}

/** The median and the 95th percentile under the stack: a mark at each with its name (the values are in the line above the figure). */
function Marks({ width, y, lo, hi, median, p95 }: { width: number; y: number; lo: number; hi: number; median: number; p95: number }) {
  const xm = logX(median, lo, hi, width), xp = logX(p95, lo, hi, width)
  const left = xm >= 48 // the median's name goes left of its mark, the p95's right of its own, so they part
  const p95Right = xp <= width - 26
  const clash = !left && p95Right && xp - xm < 52 || left && !p95Right && xp - xm < 4
  return (
    <g transform={`translate(0,${y})`}>
      <path className="swm-mark-t" d={`M${xm},3 l-4,7 h8 z`} />
      <text className="swm-mark-l" x={left ? xm - 7 : xm + 7} y={11} textAnchor={left ? 'end' : 'start'}>median</text>
      <path className="swm-mark-t" d={`M${xp},3 l-4,7 h8 z`} />
      {!clash && <text className="swm-mark-l" x={p95Right ? xp + 7 : xp - 7} y={11} textAnchor={p95Right ? 'start' : 'end'}>p95</text>}
    </g>
  )
}

/** What a dot is, while the pointer is on it (a click pins the whole of it). */
function HoverTip({ doc, s, i, role, x, y }: { doc: TraceDoc; s: ExecSwarm; i: number; role: Role; x: number; y: number }) {
  const row = s.rows[i]
  if (!row) return null
  const right = x + 280 > window.innerWidth
  return createPortal(
    <div className="swm-tip small" style={{ left: right ? x - 12 : x + 14, top: y + 14, translate: right ? '-100% 0' : undefined }} role="tooltip">
      <b>#{row.execNo}</b> {fmtDur(row.e)} <span className="muted">· mostly {roleLabel[role]}{row.ev >= 0 && role !== 'cpu' && role !== 'unaccounted' ? ` (${doc.events[row.ev]?.name})` : ''}</span>
    </div>,
    document.body,
  )
}

/** An execution's figures, pinned at its dot: elapsed, CPU, the waits by class, what is left, the largest event, the rows, the EXEC's line. */
function PinPop({ doc, s, i, role, wallOffsetUs, anchor, picked, onPick, onClose }: { doc: TraceDoc; s: ExecSwarm; i: number; role: Role; /** of the execution's own tim clock; 0 = unknown */ wallOffsetUs: number; anchor: PopAnchor; picked: boolean; onPick: () => void; onClose: () => void }) {
  const root = usePopover(anchor, onClose, [i])
  const row = s.rows[i]
  const left = unaccounted(row)
  const parts = components(row, s.classes)
  const share = (us: number) => (row.e > 0 ? ` · ${pct(us / row.e)}` : '')
  return createPortal(
    <div className="stmt-pop swm-pop small" ref={root} role="dialog" aria-label={`Execution #${row.execNo}`} onKeyDown={(e) => e.stopPropagation()}>
      <button type="button" className="quiet stmt-pop-x" data-first onClick={onClose} aria-label="Close" title="close (Esc)">×</button>
      <div className="swm-pop-h"><b>Execution #{row.execNo}</b><span className="muted">mostly {roleLabel[role]}</span></div>
      <dl className="swm-pop-facts">
        <div><dt>Elapsed</dt><dd title={exact(row.e)}>{fmtDur(row.e)}</dd></div>
        <div><dt><Sw role="cpu" />CPU</dt><dd title={exact(row.c)}>{fmtDur(row.c)}{share(row.c)}</dd></div>
        {s.classes.map((cls, k) => (row.w[k] > 0 ? <div key={cls}><dt><Sw role={roleOfClass(cls, false)} />{cls} waits</dt><dd title={exact(row.w[k])}>{fmtDur(row.w[k])}{share(row.w[k])}</dd></div> : null))}
        <div><dt><Sw role="unaccounted" />Unaccounted</dt><dd title={exact(left)}>{fmtDur(left)}{left > 0 ? share(left) : ''}</dd></div>
        {row.ev >= 0 && <div className="wide"><dt>Largest wait event</dt><dd title={exact(row.evUs)}>{doc.events[row.ev]?.name} · {fmtDur(row.evUs)}</dd></div>}
        <div><dt>Rows</dt><dd>{fmtInt(row.r)}</dd></div>
        <div><dt>Start</dt><dd>{wallOffsetUs ? fmtWall(row.startTim + wallOffsetUs, doc.tzOffsetMin) : `+${fmtDur(row.startTim - (doc.file.files?.[doc.fileOfCtx(row.ctx)]?.firstTim ?? doc.span.firstTim))}`}</dd></div>
        {row.mis > 0 && <div><dt>Hard parse</dt><dd>on this EXEC</dd></div>}
        <div><dt>EXEC</dt><dd><LineRef line={row.line} file={doc.fileOfCtx(row.ctx)} /></dd></div>
      </dl>
      {parts.length > 0 && row.e > 0 && (
        <div className="swm-pop-bar" aria-hidden="true">
          {parts.filter((c) => c.us > 0).map((c) => <span key={c.role} style={{ flexGrow: c.us, background: `var(--c-${c.role})` }} />)}
        </div>
      )}
      <div className="swm-pop-acts"><button type="button" onClick={onPick} aria-pressed={picked} title="two picked executions are compared side by side (shift-click a dot does the same)">{picked ? 'Picked for A | B' : 'Pick for A | B'}</button></div>
    </div>,
    document.body,
  )
}

function Sw({ role }: { role: Role }) {
  return <span className={`swatch swm-swatch ${role}`} style={{ background: `var(--c-${role})` }} aria-hidden="true" />
}
