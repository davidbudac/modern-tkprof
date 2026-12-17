import { useMemo, useRef, useState, type PointerEvent } from 'react'
import type { TraceDoc } from '../data/doc'
import { ctxKey } from '../data/fileset'
import { fmtDur, fmtWall } from '../data/format'
import { scopeOf, type Scope } from '../state/store'
import { useAxis } from '../data/scopedstmts'
import { useStore, useActions, useStoreApi } from '../state/session'
import { sourceOf, useSourceQuery, type DataSource, type Maybe } from '../data/source'
import { foldTimeline, type TimelineRaw, type TimelineSeries } from '../data/derive'
import { fitTicks, ticks } from '../data/scale'
import { useAxisFit } from '../components/useAxisFit'
import { roleLabel, roleOrder, type Role } from '../components/colors'
import { Shimmer } from '../components/motion'
import { clockOffsetUs, sessionLanes, type SessionLane } from '../data/sessionlanes'
import type { CoStallClock } from '../data/types'
import '../styles/timeline.css'

const MAX_LANES = 24
const LANE_H = 30
const AXIS_H = 20
const LABEL_W = 260
const BUCKETS = 480
const MAX_BUCKETS = 20000 // the engine refuses a timeline of more than 100000 buckets
const PARALLEL = 3 // lanes asked of a server at once
const STALL_H = 40

/** One lane's buckets folded by colour role: CPU, then the wait classes. */
interface LaneSeries { starts: number[]; series: TimelineSeries[] }

/** The lanes' timelines: one query of `source.timeline` over each lane's contexts, a few at a time from a server. */
function laneTimelines(source: DataSource, lanes: SessionLane[], bucketUs: number, includeIdle: boolean, signal: AbortSignal): Maybe<(TimelineRaw | null)[]> {
  const one = (l: SessionLane) => source.timeline(bucketUs, { window: null, files: null, contexts: l.contexts, includeIdle }, signal)
  if (!source.remote) return lanes.map((l) => one(l) as TimelineRaw | null)
  return (async () => {
    const out: (TimelineRaw | null)[] = new Array(lanes.length).fill(null)
    let next = 0
    const work = async () => { while (next < lanes.length) { const i = next++; out[i] = await one(lanes[i]) } }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, lanes.length) }, work))
    return out
  })()
}

/**
 * The sessions of the set on one time axis: a lane per session (the longest `MAX_LANES`, by their first call; the rest in one
 * lane), each a strip of its CPU and its waits by class per time bucket, as high as the share of the bucket. PX slaves
 * attached to a coordinator are its work and have no lane. Only the sessions of one tim clock: a set traced on several
 * hosts or boots says how many are left out. Drag to set the window; a label narrows the views to that session.
 */
export function SessionLanes({ doc }: { doc: TraceDoc }) {
  const actions = useActions()
  const store = useStoreApi()
  const state = useStore((s) => s)
  const scope: Scope = scopeOf(state)
  const win = state.window
  const sl = useMemo(() => sessionLanes(doc, scope, MAX_LANES), [doc, scope.contexts]) // eslint-disable-line react-hooks/exhaustive-deps
  const rows = useMemo(() => (sl.rest ? [...sl.lanes, sl.rest] : sl.lanes), [sl])
  const scoped = useAxis(doc) // the selected files' / sessions' range, else the whole trace
  // with sessions of another tim clock left out, that range spans both clocks' tims: the lanes' own range is the axis
  const full = useMemo(() => {
    if (sl.otherClocks === 0 || rows.length === 0) return scoped
    const lo = Math.min(...rows.map((r) => r.firstTim)), hi = Math.max(...rows.map((r) => r.lastTim))
    return hi > lo ? { base: lo, span: hi - lo, narrowed: true } : scoped
  }, [scoped, sl.otherClocks, rows])
  // a window inside the range is the axis (as the statement lanes' chart zooms to it)
  const inRange = win && win.endTim > full.base && win.startTim < full.base + full.span ? win : null
  const base = inRange ? Math.max(inRange.startTim, full.base) : full.base
  const span = (inRange ? Math.min(inRange.endTim, full.base + full.span) : full.base + full.span) - base
  // buckets are counted from the trace's start, so a short range of a long trace needs a coarser bucket than span / BUCKETS
  const bucketUs = Math.max(1, Math.ceil(span / BUCKETS), Math.ceil(doc.spanUs() / MAX_BUCKETS))
  const source = sourceOf(doc)
  const q = useSourceQuery(source, `sesslanes:${bucketUs}:${scope.includeIdle ? 1 : 0}:${rows.map((r) => ctxKey(r.contexts)).join('|')}`,
    (signal) => (source.ready && span > 0 ? laneTimelines(source, rows, bucketUs, scope.includeIdle, signal) : null), 'sesslanes')
  const series = useMemo<(LaneSeries | null)[] | null>(() => q.data?.map((raw) => (raw ? foldTimeline(doc, raw, 'class') : null)) ?? null, [doc, q.data])
  // the classes on screen, for the legend
  const roles = useMemo(() => {
    const seen = new Set<Role>()
    for (const s of series ?? []) for (const x of s?.series ?? []) if (x.values.some((v) => v > 0)) seen.add(x.role)
    return roleOrder.filter((r) => seen.has(r))
  }, [series])

  // the co-stall rule's count of sessions stalling on the lanes' clock (doc.stats.stalls), with its reported co-stalls
  const stalls = useMemo(() => doc.stats.stalls?.clocks.find((c) => c.clock === sl.clock) ?? null, [doc, sl.clock])
  const rule = doc.stats.stalls

  const offUs = clockOffsetUs(doc, sl.clock) // the lanes' clock, not the span's
  const tk = useMemo(() => ticks(span, 8), [span])
  const axisFit = useAxisFit<HTMLDivElement>()
  const fine = tk.step < 1000
  const wall = (tim: number) => (offUs ? fmtWall(tim + offUs, doc.tzOffsetMin, { micros: fine }) : `+${fmtDur(tim - full.base)}`)
  const tickText = (t: number, i: number) => {
    if (!offUs) return i === 0 ? `+${fmtDur(base - full.base)}` : `+${fmtDur(base + t - full.base)}`
    const s = fmtWall(base + t + offUs, doc.tzOffsetMin, { micros: fine })
    return i === 0 ? s : tk.step >= 1e6 ? s.slice(0, 8) : s
  }
  const x = (tim: number) => (100 * (tim - base)) / span

  // drag: the window; a click on empty space clears it (as the statement lanes)
  const ref = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ x0: number; x1: number } | null>(null)
  const [, repaint] = useState(0)
  const setDrag = (d: { x0: number; x1: number } | null) => { dragRef.current = d; repaint((n) => n + 1) }
  const timAt = (clientX: number) => {
    const r = ref.current?.getBoundingClientRect()
    return r ? base + Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * span : base
  }
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* synthetic events have no active pointer */ }
    setDrag({ x0: e.clientX, x1: e.clientX })
  }
  const onMove = (e: PointerEvent<HTMLDivElement>) => { const d = dragRef.current; if (d) setDrag({ ...d, x1: e.clientX }) }
  const onUp = () => {
    const d = dragRef.current
    if (!d) return
    setDrag(null)
    if (Math.abs(d.x1 - d.x0) < 4) { if (store.getState().window) actions.setWindow(null); return }
    const a = timAt(Math.min(d.x0, d.x1)), b = timAt(Math.max(d.x0, d.x1))
    actions.setWindow(b - a < span * 0.999 ? { startTim: a, endTim: b } : null)
  }

  if (!source.ready) return <p className="callout">No fact tables (<code>-facts=false</code>): no time per session. Regenerate with facts or open with <code>mtkprof serve -facts=false</code>.</p>
  if (span <= 0) return <p className="muted small">No time information.</p>
  if (rows.length === 0) return <p className="muted small">No session with time in the selection.</p>

  const drag = dragRef.current
  const dragRect = drag && ref.current ? (() => {
    const r = ref.current!.getBoundingClientRect()
    return { left: Math.max(0, Math.min(drag.x0, drag.x1) - r.left), width: Math.min(r.width, Math.abs(drag.x1 - drag.x0)) }
  })() : null
  const endLabel = wall(base + span)
  const tickLabels = fitTicks(tk.at.map((t, i) => ({ at: t / span, text: tickText(t, i), t })), endLabel, axisFit.width, axisFit.measure)
  const selected = state.contexts
  const only = (l: SessionLane) => !!selected && selected.size === l.contexts.size && [...l.contexts].every((id) => selected.has(id))

  return (
    <>
      <div className="lane-legend" role="list" aria-label="Classes">
        {roles.map((r) => <span className="k" role="listitem" key={r}><i className="swatch" style={{ background: `var(--c-${r})` }} />{roleLabel[r]}</span>)}
        <span className="dim">{`height: share of each ${fmtDur(bucketUs)} bucket`}{sl.rest ? ` · ${sl.lanes.length} longest sessions, the rest in one lane` : ''}</span>
        {stalls && stalls.found.some((x) => x.reported) && <span className="k" role="listitem"><i className="swatch costall-swatch" />sessions stalled together</span>}
      </div>
      {sl.otherClocks > 0 && (
        <p className="callout">{`${sl.otherClocks} session${sl.otherClocks === 1 ? '' : 's'} on another tim clock left out: their tim values do not compare with these. Select their files to see them.`}</p>
      )}
      <div className="lanes session-lanes" style={{ gridTemplateColumns: `${LABEL_W}px minmax(0, 1fr)` }}>
        <div className="lanes-labels">
          <div className="lanes-axis-pad" style={{ height: AXIS_H }} />
          {rows.map((l) => (
            <div key={l.key} className={'lane-label' + (only(l) ? ' on' : '')} style={{ height: LANE_H }}>
              {l.key >= 0
                ? <button className="link t mono" title={`${l.title}\nclick: only this session`} onClick={() => actions.setContexts(new Set(l.contexts))}>{l.label}</button>
                : <span className="t dim" title={l.title}>{l.label}</span>}
            </div>
          ))}
          {stalls && rule && (
            <div className="lane-label strip stall-label" style={{ height: STALL_H }}
              title={`sessions in a stalling stretch: at least ${Math.round(rule.share * 100)} % of the ${rule.windowMs} ms around them in non-idle waits or unaccounted call time; the line: ${rule.minSessions} sessions`}>
              <span className="t">{`sessions stalling (of ${stalls.sessions}; line: ${rule.minSessions})`}</span>
            </div>
          )}
        </div>
        <div className={'lanes-plot' + (q.loading ? ' stale' : '')} ref={ref} style={{ height: AXIS_H + rows.length * LANE_H + (stalls && rule ? STALL_H : 0) }}
          onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => setDrag(null)}>
          <div className="lanes-axis" ref={axisFit.ref} style={{ height: AXIS_H }}>
            {tickLabels.map((t) => <span key={t.t} style={{ left: `${x(base + t.t)}%` }} className={t.t === 0 ? 'first' : undefined}>{t.text}</span>)}
            <span className="last">{endLabel}</span>
          </div>
          <div className="lanes-grid" style={{ backgroundSize: `${(100 * tk.step) / span}% 100%` }} />
          {rows.map((l, i) => (
            <div key={l.key} className="lane" style={{ height: LANE_H }}>
              {series?.[i] ? <LaneStrip s={series[i]!} bucketUs={bucketUs} base={base} span={span} label={wall} who={l.label} />
                : !series && i === 0 ? <span className="muted small"><Shimmer>Loading…</Shimmer></span> : null}
            </div>
          ))}
          {stalls && rule && <StallStrip c={stalls} k={rule.minSessions} base={base} span={span} label={wall} />}
          {stalls?.found.filter((c) => c.reported && c.to > base && c.from < base + span).map((c) => (
            <div key={c.from} className="costall-band" style={{ top: AXIS_H, left: `${x(Math.max(base, c.from))}%`, width: `max(2px, ${x(Math.min(base + span, c.to)) - x(Math.max(base, c.from))}%)` }}
              title={`${wall(c.from)}: ${fmtDur(c.to - c.from)}, ${c.sessions} sessions stalled together; ${c.causes.map((k) => `${k.event < 0 ? 'unaccounted time' : doc.events[k.event]?.name ?? k.event} ${fmtDur(k.us)}`).join(', ')}; as wide in ${c.beaten} of ${stalls.rotations} rotations`} />
          ))}
          {win && !drag && win.endTim > base && win.startTim < base + span && (win.startTim > base || win.endTim < base + span) && (
            <div className="brush" style={{ left: `${x(Math.max(base, win.startTim))}%`, width: `${x(Math.min(base + span, win.endTim)) - x(Math.max(base, win.startTim))}%` }}>
              <b>window {fmtDur(win.endTim - win.startTim)}</b>
            </div>
          )}
          {dragRect && dragRect.width > 3 && <div className="brush dragging" style={dragRect} />}
        </div>
      </div>
    </>
  )
}

const STALL_COLS = 600

/**
 * The co-stall rule's count of sessions in a stalling stretch over the axis, with the K line: per column (1/600 of the
 * axis) the most sessions stalling at any moment of it, as high as the most on screen or K, whichever is higher.
 */
function StallStrip({ c, k, base, span, label }: { c: CoStallClock; k: number; base: number; span: number; label: (tim: number) => string }) {
  const H = STALL_H - 1
  const { d, top } = useMemo(() => {
    const col = new Int32Array(STALL_COLS)
    let i = 0
    while (i < c.at.length && c.at[i] <= base) i++
    let n = i > 0 ? c.n[i - 1] : 0 // the count at base
    let from = 0 // the column the count n holds from
    const fill = (to: number) => { for (let x = from; x <= Math.min(to, STALL_COLS - 1); x++) col[x] = Math.max(col[x], n) }
    for (; i < c.at.length && c.at[i] < base + span; i++) {
      const x = Math.floor(((c.at[i] - base) / span) * STALL_COLS)
      fill(x)
      n = c.n[i]
      from = x
    }
    fill(STALL_COLS - 1)
    const top = Math.max(k, 1, ...col)
    const y = (v: number) => (H - 1 - (v / top) * (H - 5)).toFixed(2)
    const w = 100 / STALL_COLS
    let d = `M0,${H}`
    for (let x = 0; x < STALL_COLS; x++) d += `L${(x * w).toFixed(3)},${y(col[x])}L${((x + 1) * w).toFixed(3)},${y(col[x])}`
    return { d: d + `L100,${H}Z`, top }
  }, [c, base, span, k, H])
  const ky = H - 1 - (k / top) * (H - 5)
  return (
    <svg className="strip stall-strip" style={{ height: H }} viewBox={`0 0 100 ${H}`} preserveAspectRatio="none" aria-label={`sessions stalling, from ${label(base)}`}>
      <title>{`sessions in a stalling stretch, at most ${top} on this axis; the line: ${k}`}</title>
      <path d={d} className="stall-area" vectorEffect="non-scaling-stroke" />
      <line x1={0} x2={100} y1={ky} y2={ky} className="stall-k" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

/** One session's buckets: CPU at the bottom, then its wait classes, each as high as its share of the bucket. */
function LaneStrip({ s, bucketUs, base, span, label, who }: { s: LaneSeries; bucketUs: number; base: number; span: number; label: (tim: number) => string; who: string }) {
  const H = LANE_H - 1
  const w = (100 * bucketUs) / span
  const pc = (us: number) => { const p = (100 * us) / bucketUs; return p < 1 ? '<1' : String(Math.round(p)) }
  return (
    <svg className="strip" shapeRendering="crispEdges" style={{ height: H, borderBlockEnd: 0 }} viewBox={`0 0 100 ${H}`} preserveAspectRatio="none" aria-label={`${who} over time`}>
      {s.starts.map((start, b) => {
        if (start + bucketUs <= base || start >= base + span) return null
        const busy = s.series.filter((x) => x.values[b] > 0)
        if (busy.length === 0) return null
        let y = H - 1
        const tip = `${who} · ${label(start)} · ` + [...busy].sort((p, q) => q.values[b] - p.values[b]).map((x) => `${x.label} ${pc(x.values[b])}%`).join(' · ')
        return (
          <g key={b}><title>{tip}</title>
            {busy.map((x) => {
              const h = Math.min(1, x.values[b] / bucketUs) * (H - 3)
              y -= h
              return <rect key={x.key} x={(100 * (start - base)) / span} y={y} width={w} height={h} fill={`var(--c-${x.role})`} />
            })}
          </g>
        )
      })}
    </svg>
  )
}
