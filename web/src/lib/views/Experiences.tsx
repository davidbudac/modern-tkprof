// User experiences (data/experiences.ts): the strip of the Overview's and the Timeline's time axis (every session's
// experiences, blocks between its think gaps, concurrent sessions stacked) and the list of the Sessions view. Hover: what one
// is; click: the app scoped to it (its span the window, its session's contexts the selection).
import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import type { TraceDoc } from '../data/doc'
import { sourceOf, useSourceQuery } from '../data/source'
import { useActions, useStore } from '../state/session'
import { ctxKey, effectiveContexts, sessionLabel } from '../data/fileset'
import { experienceScope, type Experience, type Experiences } from '../data/experiences'
import { experienceAt, packExperiences } from '../data/exppack'
import { fmtDur, fmtInt, fmtPct, fmtWall, preview } from '../data/format'
import { cssColor, resolveVar, roleOfClass, type Role } from '../components/colors'
import { DataTable, type Column } from '../components/DataTable'
import { LineRef } from '../components/LineRef'
import { StmtLink } from '../components/StmtLink'
import { NONE } from '../data/types'

/** the thresholds offered (µs); another value set elsewhere is listed too */
export const THINK_CHOICES = [1_000, 10_000, 100_000, 500_000, 1_000_000, 2_000_000, 5_000_000, 10_000_000, 60_000_000]

const ROW_MAX = 10
const STRIP_MAX_H = 96
const ROWS_MAX = 48

/** The experiences of the sessions of the selected files at the store's threshold (the window and the session selection do not narrow them: picking one keeps the others in view). */
export function useExperiences(doc: TraceDoc) {
  const thinkUs = useStore((s) => s.thinkUs)
  const files = useStore((s) => s.files)
  const contexts = useMemo(() => effectiveContexts(doc, files, null), [doc, files])
  const source = sourceOf(doc)
  const q = useSourceQuery(source, `experiences:${thinkUs}|${ctxKey(contexts)}`, (signal) => source.experiences(thinkUs, contexts, signal), 'experiences')
  return { x: q.data ?? null, loading: q.loading, error: q.error, ready: source.ready, thinkUs }
}

/** The experience the app is scoped to: the window is its span. */
export function useActiveExperience(x: Experiences | null): Experience | null {
  const win = useStore((s) => s.window)
  return useMemo(() => (x && win ? x.list.find((e) => e.startTim === win.startTim && e.endTim === win.endTim) ?? null : null), [x, win])
}

export function expRole(doc: TraceDoc, e: Experience): Role {
  switch (e.component.kind) {
    case 'cpu': return 'cpu'
    case 'idle': return 'idle'
    case 'unaccounted': return 'unaccounted'
  }
  const ev = doc.events[e.component.event]
  return ev ? roleOfClass(ev.class, ev.idle) : 'other'
}

function thinkLabel(us: number): string {
  return us >= 1_000_000 ? `${us / 1_000_000} s` : us >= 1000 ? `${us / 1000} ms` : `${us} µs`
}

export function ThinkSelect({ compact = false }: { compact?: boolean }) {
  const actions = useActions()
  const thinkUs = useStore((s) => s.thinkUs)
  const choices = THINK_CHOICES.includes(thinkUs) ? THINK_CHOICES : [...THINK_CHOICES, thinkUs].sort((a, b) => a - b)
  return (
    <label className={'exp-think' + (compact ? ' compact' : '')} title="the think time (waits for the client between calls, or no activity) that separates two experiences of a session">
      <span>{compact ? 'think ≥' : 'think time ≥'}</span>
      <select value={thinkUs} onChange={(e) => actions.setThink(Number(e.target.value))} aria-label="Think time that separates experiences">
        {choices.map((us) => <option key={us} value={us}>{thinkLabel(us)}</option>)}
      </select>
    </label>
  )
}

function useWall(doc: TraceDoc) {
  return (tim: number) => (doc.wallOffsetUs ? fmtWall(doc.wallOf(tim), doc.tzOffsetMin, { micros: false }) : `+${fmtDur(tim - doc.span.firstTim)}`)
}

/** One experience in words: the tooltip of the strip. */
function ExpSummary({ doc, e }: { doc: TraceDoc; e: Experience }) {
  const wall = useWall(doc)
  const ctx = doc.contexts[e.context]
  const entry = e.entry.stmt !== NONE ? doc.statements[e.entry.stmt] : undefined
  return (
    <>
      <b>Experience #{e.id} · {fmtDur(e.responseUs)}</b>
      <span>{ctx ? sessionLabel(ctx) : '–'}{ctx?.module ? ` · ${ctx.module}` : ''}{ctx?.action ? ` / ${ctx.action}` : ''}</span>
      <span>{wall(e.startTim)} → {wall(e.endTim)}{e.gapUs > 0 ? ` · after ${fmtDur(e.gapUs)} of think time` : ''}</span>
      <span>{fmtInt(e.calls)} calls · largest: {e.component.name} {fmtPct(e.component.us, e.responseUs, 0)}</span>
      {entry && <span className="mono">{doc.label(entry)} {preview(entry.text, 60)}</span>}
      <span className="dim">click: scope to it</span>
    </>
  )
}

/**
 * The experiences on a time axis: one block per experience from its start to its end, coloured by its largest component,
 * concurrent sessions stacked; the one the app is scoped to outlined. `gutter`: the label column's width (the Overview's
 * grid), 0 = a header line above the strip.
 */
export function ExperienceStrip({ doc, axis, gutter }: { doc: TraceDoc; axis: { base: number; span: number }; gutter: boolean }) {
  const actions = useActions()
  const theme = useStore((s) => s.theme)
  const { x, loading, error, ready } = useExperiences(doc)
  const active = useActiveExperience(x)
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [width, setWidth] = useState(0)
  const [hover, setHover] = useState<{ e: Experience; x: number; y: number } | null>(null)
  const { base, span } = axis

  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(Math.floor(el.clientWidth)))
    ro.observe(el)
    setWidth(Math.floor(el.clientWidth))
    return () => ro.disconnect()
  }, [x])

  const usPerPx = width > 0 && span > 0 ? span / width : 1
  // pack in pixels: two blocks of a row at least 2 px apart
  const packed = useMemo(() => (x ? packExperiences(x.list.filter((e) => e.endTim >= base && e.startTim <= base + span), 2 * usPerPx) : null), [x, base, span, usPerPx])
  const nRows = Math.min(packed?.rows.length ?? 0, ROWS_MAX)
  const rowH = nRows ? Math.max(2, Math.min(ROW_MAX, Math.floor(STRIP_MAX_H / nRows))) : ROW_MAX
  const height = Math.max(nRows * rowH, rowH)

  useEffect(() => {
    const cv = canvas.current
    if (!cv || !packed || width <= 0 || span <= 0) return
    const dpr = window.devicePixelRatio || 1
    cv.width = Math.round(width * dpr)
    cv.height = Math.round(height * dpr)
    const g = cv.getContext('2d')
    if (!g) return
    g.scale(dpr, dpr)
    g.clearRect(0, 0, width, height)
    const colors = new Map<Role, string>()
    const color = (r: Role) => { let c = colors.get(r); if (!c) { c = cssColor(r); colors.set(r, c) } return c }
    const px = (tim: number) => ((tim - base) / span) * width
    packed.rows.forEach((row, r) => {
      const y = (r % ROWS_MAX) * rowH
      for (const e of row) {
        const x0 = Math.max(0, px(e.startTim)), x1 = Math.min(width, px(e.endTim))
        g.fillStyle = color(expRole(doc, e))
        g.fillRect(x0, y + (rowH > 4 ? 1 : 0), Math.max(1.5, x1 - x0), rowH > 4 ? rowH - 2 : rowH)
      }
    })
    if (active) {
      const r = packed.rows.findIndex((row) => row.includes(active))
      if (r >= 0) {
        const x0 = Math.max(0, px(active.startTim)), x1 = Math.min(width, px(active.endTim))
        g.strokeStyle = resolveVar('--ink')
        g.lineWidth = 1.5
        g.strokeRect(x0 - 1, (r % ROWS_MAX) * rowH + 0.5, Math.max(3, x1 - x0 + 2), rowH - 1)
      }
    }
  }, [doc, packed, width, height, rowH, base, span, active, theme])

  const at = (ev: { clientX: number; clientY: number }): Experience | null => {
    if (!packed || !box.current) return null
    const r = box.current.getBoundingClientRect()
    const row = Math.floor((ev.clientY - r.top) / rowH)
    const tim = base + ((ev.clientX - r.left) / r.width) * span
    // rows past ROWS_MAX are drawn over the first ones: look in each
    for (let k = row; k < packed.rows.length; k += ROWS_MAX) {
      const e = experienceAt(packed, k, tim, 3 * usPerPx)
      if (e) return e
    }
    return null
  }
  const onMove = (ev: PointerEvent<HTMLDivElement>) => {
    const e = at(ev)
    const r = box.current!.getBoundingClientRect()
    setHover(e ? { e, x: ev.clientX - r.left, y: ev.clientY - r.top } : null)
  }
  const pick = (e: Experience) => {
    if (!x) return
    const s = experienceScope(x, e)
    actions.pickExperience(e.startTim, e.endTim, [...s.contexts])
  }

  const count = x ? `${fmtInt(x.count)} in ${fmtInt(x.sessions.length)} session${x.sessions.length === 1 ? '' : 's'}` : ''
  const events = useStore((s) => !!s.events)
  const label = (
    <>
      <span className="ov-gl">User experiences</span>
      <span className="ov-gs exp-gs"><ThinkSelect compact />{count && <span title={events ? 'the event filter does not narrow the experiences' : undefined}>{count}{events ? ' · unfiltered' : ''}</span>}</span>
    </>
  )
  const body = !ready ? <p className="muted small">Experiences need the trace's calls and waits (a document with facts, or a server).</p>
    : error ? <p className="muted small">Experiences unavailable: {error}</p>
    : !x ? <p className="muted small">{loading ? 'Finding experiences…' : 'Experiences unavailable.'}</p>
    : x.count === 0 ? <p className="muted small">No experiences in this selection.</p>
    : (
      <div className={'exp-strip' + (loading ? ' stale' : '')} ref={box} style={{ height }} onPointerMove={onMove} onPointerLeave={() => setHover(null)}
        onClick={(ev) => { const e = at(ev); if (e) pick(e) }} role="img" aria-label={`User experiences: ${count}`}>
        <canvas ref={canvas} style={{ width: '100%', height }} />
        {hover && (
          <div className="exp-tip" style={{ left: Math.min(hover.x + 12, Math.max(0, width - 280)), top: hover.y + 14 }}>
            <ExpSummary doc={doc} e={hover.e} />
          </div>
        )}
      </div>
    )
  if (gutter) return <div className="ov-fig ov-exp"><div className="ov-gut">{label}</div>{body}</div>
  return <div className="exp-block"><div className="exp-head">{label}</div>{body}</div>
}

/** The experiences as a table, longest first; a click scopes the app to one. */
export function ExperienceList({ doc }: { doc: TraceDoc }) {
  const actions = useActions()
  const { x, loading, error, ready } = useExperiences(doc)
  const active = useActiveExperience(x)
  const wall = useWall(doc)
  const events = useStore((s) => !!s.events)
  const resp = x?.responseUs ?? 0
  const cols: Column<Experience>[] = useMemo(() => [
    { key: 'id', header: '#', align: 'end', render: (e) => e.id, sort: (e) => e.id, width: '4rem' },
    { key: 'sess', header: 'Session', className: 'clip', render: (e) => { const c = doc.contexts[e.context]; return c ? `${sessionLabel(c)}${c.module ? ` · ${c.module}` : ''}` : '–' }, sort: (e) => e.session },
    { key: 'start', header: 'Start', render: (e) => wall(e.startTim), sort: (e) => e.startTim },
    { key: 'resp', header: 'Response', align: 'end', render: (e) => fmtDur(e.responseUs), sort: (e) => e.responseUs, bar: true },
    { key: 'pct', header: '%', align: 'end', title: 'share of the experiences\' response time', render: (e) => fmtPct(e.responseUs, resp, 1), sort: (e) => e.responseUs },
    { key: 'gap', header: 'Think before', align: 'end', title: 'think time since the session\'s previous experience', render: (e) => (e.gapUs > 0 ? fmtDur(e.gapUs) : '–'), sort: (e) => e.gapUs },
    { key: 'calls', header: 'Calls', align: 'end', render: (e) => fmtInt(e.calls), sort: (e) => e.calls },
    { key: 'comp', header: 'Largest', className: 'clip', render: (e) => <><i className="swatch" style={{ background: `var(--c-${expRole(doc, e)})` }} /> {e.component.name} {fmtPct(e.component.us, e.responseUs, 0)}</>, sort: (e) => e.component.us / Math.max(1, e.responseUs) },
    { key: 'stmt', header: 'Entry statement', className: 'clip', render: (e) => (e.entry.stmt !== NONE && doc.statements[e.entry.stmt] ? <><StmtLink doc={doc} id={e.entry.stmt} /> {preview(doc.statements[e.entry.stmt].text, 80)}</> : '–'), sort: (e) => e.entry.us },
    { key: 'line', header: 'Line', align: 'end', render: (e) => <LineRef line={e.firstLine} file={e.file} bare />, sort: (e) => e.file * 1e9 + e.firstLine },
  ], [doc, wall, resp])
  return (
    <section className="section">
      <header><h2>User experiences</h2>
        <span className="hint">{x ? `${fmtInt(x.count)} in ${fmtInt(x.sessions.length)} session${x.sessions.length === 1 ? '' : 's'} · Σ ${fmtDur(x.responseUs)}${x.list.length < x.count ? ` · the ${fmtInt(x.list.length)} longest listed` : ''} · ` : ''}each session cut at its think time · click: scope to one{events ? ' · not narrowed by the event filter' : ''}</span>
        <span className="tools"><ThinkSelect /></span>
      </header>
      {!ready ? <p className="muted small">Experiences need the trace's calls and waits (a document with facts, or a server).</p>
        : error ? <p className="muted small">Experiences unavailable: {error}</p>
        : !x ? <p className="muted small">{loading ? 'Finding experiences…' : 'Experiences unavailable.'}</p>
        : <DataTable label="User experiences" columns={cols} rows={x.list} rowKey={(e) => e.id} selectedKey={active?.id ?? null} defaultSort={{ key: 'resp', dir: 'desc' }} maxHeight="40dvh" rowHeight={28}
            onRowClick={(e) => actions.pickExperience(e.startTim, e.endTim, [...experienceScope(x, e).contexts])} empty="No experiences in this selection" />}
    </section>
  )
}
