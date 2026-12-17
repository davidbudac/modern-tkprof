import { useLayoutEffect, useRef, useState } from 'react'
import { fmtCompact, fmtDur, fmtInt, fmtPct } from '../data/format'
import type { ComponentRow, StmtWait } from '../data/derive'
import type { TraceDoc } from '../data/doc'
import { responseUs } from '../data/response'
import { fitTicks, ticks, tickLabel, tickUnit } from '../data/scale'
import { useAxisFit } from '../components/useAxisFit'
import { labelInk } from '../components/colors'
import { useThemeTick } from '../components/useThemeTick'
import { NONE, type StmtStats } from '../data/types'
import { shadeCss } from '../data/eventshades'
import type { EventHighlight } from './eventHighlight'

/* The Overview's response-time figure (axis and bar), shared by the page's two layouts (Overview.tsx, OverviewConsole.tsx). */

export function Axis({ totalUs }: { totalUs: number }) {
  const tk = ticks(totalUs)
  const fit = useAxisFit<HTMLDivElement>()
  const end = fmtDur(totalUs)
  // a tick label that would run into the total, or into the label before it, is left out (as the lanes' axis)
  const labels = fitTicks(tk.at.map((t, i) => ({ at: t / totalUs, text: i === 0 ? `0 ${tickUnit(tk.step)}` : tickLabel(t, tk.step), t })), end, fit.width, fit.measure)
  return (
    <div className="axis" ref={fit.ref}>
      {labels.map((l) => <i key={l.t} className={l.t === 0 ? 'first' : undefined} style={{ left: `${(100 * l.t) / totalUs}%` }}>{l.text}</i>)}
      <i className="last">{end}</i>
    </div>
  )
}

/** Measured width of an element, for deciding which labels fit. */
function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null)
  const [w, setW] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setW(el.clientWidth))
    ro.observe(el)
    setW(el.clientWidth)
    return () => ro.disconnect()
  }, [])
  return [ref, w]
}

const MIN_SEG = 0.004

/** A component's colour: a wait event in its shade (eventshades.ts), CPU in its own. */
export const rowColor = (r: ComponentRow, shades: Map<number, number>) => (r.kind === 'wait' ? shadeCss(r.role, shades.get(r.event) ?? 0) : `var(--c-${r.role})`)

/** The response-time bar: one segment per component, on the axis above it; a click on a wait event's segment highlights it (`hl`). */
export function Track({ rows, totalUs, shades, hl }: { rows: ComponentRow[]; totalUs: number; shades: Map<number, number>; hl?: EventHighlight }) {
  const [ref, width] = useWidth<HTMLDivElement>()
  useThemeTick() // the labels' ink is read from the fills as the theme draws them
  const shown = rows.filter((r) => r.kind !== 'unaccounted' && r.us > 0)
  const big = shown.filter((r) => r.us / totalUs >= MIN_SEG)
  const rest = shown.filter((r) => r.us / totalUs < MIN_SEG).reduce((a, r) => a + r.us, 0)
  const scale = Math.max(totalUs, shown.reduce((a, r) => a + r.us, 0))
  return (
    <div className="track" ref={ref} role="img" aria-label={big.map((r) => `${r.label} ${fmtPct(r.us, totalUs, 0)}`).join(', ')}>
      {big.map((r) => {
        const px = (width * r.us) / scale
        const fits = px >= r.label.length * 6.6 + 14
        // white or dark, whichever reads better on the fill as drawn (a role's colour or a lighter shade of it, either theme)
        const fill = rowColor(r, shades)
        const pick = hl && r.event !== NONE ? () => hl.toggle(r.event) : undefined
        const mark = hl?.event == null ? '' : hl.event === r.event ? ' hl' : ' dim'
        return (
          <div key={r.label} className={'seg' + (fits && labelInk(fill) === 'dark' ? ' ink-dark' : '') + (pick ? ' pick' : '') + mark} style={{ width: `${(100 * r.us) / scale}%`, background: fill }}
            title={`${r.label}: ${fmtDur(r.us)} (${fmtPct(r.us, totalUs)})${r.count ? `, ${fmtInt(r.count)} waits` : ''}${pick ? (hl?.event === r.event ? ' · click: stop highlighting' : ' · click: highlight on the timeline') : ''}`}
            onClick={pick}>
            {fits ? r.label : ''}
          </div>
        )
      })}
      {rest > 0 && <div className={'seg rest' + (hl?.event != null ? ' dim' : '')} style={{ width: `${(100 * rest) / scale}%` }} title={`other: ${fmtDur(rest)}`} />}
    </div>
  )
}

/** One line per statement: top wait, volume, plan, recursive work. */
export function Note({ doc, st, waits }: { doc: TraceDoc; st: StmtStats; waits?: StmtWait[] }) {
  const parts: string[] = []
  const w = (waits ?? []).find((x) => x.role !== 'idle')
  const resp = responseUs(st)
  if (w && w.us / resp >= 0.2) parts.push(`${w.name} ${fmtDur(w.us)} in ${fmtInt(w.count)} wait${w.count === 1 ? '' : 's'}${w.obj > 0 && (w.role === 'userio' || w.role === 'sysio') ? ` on obj# ${w.obj}${doc.objectName(w.obj) ? ` (${doc.objectName(w.obj)})` : ''}` : ''}`)
  else if (st.cpu / resp >= 0.5) parts.push(`${fmtDur(st.cpu)} CPU`)
  if (st.executions > 1) parts.push(`${fmtInt(st.executions)} executions`)
  if (st.allCalls.rows > 0) parts.push(`${fmtCompact(st.allCalls.rows)} row${st.allCalls.rows === 1 ? '' : 's'}${st.fetch.count > 1 ? ` in ${fmtInt(st.fetch.count)} fetches` : ''}`)
  if (st.allCalls.disk > 0) parts.push(`${fmtCompact(st.allCalls.disk)} disk reads`)
  if (st.childUs >= 0.01 * st.elapsed && st.children?.length) parts.push(`${st.children.length} recursive statement${st.children.length === 1 ? '' : 's'} ${fmtPct(st.childUs, st.elapsed, 0)}`)
  if (st.planHashes?.length) parts.push(`plan ${st.planHashes.join(', ')}`)
  if (st.errors > 0) parts.push(`${st.errors} error${st.errors === 1 ? '' : 's'}`)
  return <span>{parts.join(' · ')}</span>
}
