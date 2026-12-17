import { useMemo, useRef, useState } from 'react'
import { ctxKey } from '../data/fileset'
import type { EChartsOption } from 'echarts'
import type { TraceDoc } from '../data/doc'
import { Chart } from '../components/Chart'
import { scopeOf } from '../state/store'
import { useStore, useActions } from '../state/session'
import { sourceOf, useSourceQuery } from '../data/source'
import { foldTimeline, selectionBucket } from '../data/derive'
import { useAxis } from '../data/scopedstmts'
import { resolveVar, roleOfClass, roleShade, type Role } from '../components/colors'
import { fmtDur, fmtWall, escHtml } from '../data/format'
import { Shimmer } from '../components/motion'
import { shadeCss } from '../data/eventshades'

/**
 * Stacked activity per time bucket (CPU + waits by event or by class) with a zoom slider that sets the global window. The plot
 * starts `gutter` px in (the Overview lanes' label column, where the y axis sits); events take the Overview's `shades`; the
 * legend above lists the series in the ledger's `order` (else biggest first), a click hides or shows one. `highlight` (the
 * Overview's highlighted wait event): its series (by class: its class's) is drawn out and the others dimmed; by event it has a
 * series of its own even outside the top ten, a bar of at least 3 px and an ink marker over every bucket where it has time (an
 * event of a few µs is thinner than a pixel).
 */
const HL_MARK = '\u2063highlight' // the marker series' name, left out of the tooltip
export function TimelineChart({ doc, by = 'event', shades, order, gutter, highlight = null }: { doc: TraceDoc; by?: 'event' | 'class'; shades?: Map<number, number>; order?: Map<string, number>; gutter?: number; highlight?: number | null }) {
  const actions = useActions()
  const state = useStore((s) => s)
  const win = state.window
  const axis = useAxis(doc) // the selected files' / sessions' range, else the whole trace
  const bucketUs = useMemo(() => selectionBucket(doc.spanUs(), axis.span), [doc, axis.span])
  const source = sourceOf(doc)
  const scope = { ...scopeOf(state), window: null }
  const hlEvent = highlight === null ? null : doc.events[highlight] ?? null
  const hlKey = hlEvent === null ? null : by === 'event' ? `ev${highlight}` : roleOfClass(hlEvent.class, hlEvent.idle)
  const keep = by === 'event' ? highlight : null
  const raw = useSourceQuery(source, `chart:${bucketUs}:${ctxKey(scope.contexts)}:${scope.includeIdle ? 1 : 0}`,
    (signal) => (source.ready ? source.timeline(bucketUs, scope, signal) : null), 'chart')
  const data = useMemo(() => {
    if (!raw.data) return { starts: [] as number[], series: [] as { key: string; label: string; role: Role; values: Float64Array }[] }
    const all = foldTimeline(doc, raw.data, by, 10, keep)
    if (!axis.narrowed) return all
    // only the buckets of the axis (the others are empty: the scope has no rows there)
    let lo = all.starts.findIndex((t) => t + bucketUs > axis.base)
    if (lo < 0) lo = 0
    let hi = all.starts.length
    while (hi > lo + 1 && all.starts[hi - 1] >= axis.base + axis.span) hi--
    return { starts: all.starts.slice(lo, hi), series: all.series.map((s) => ({ ...s, values: s.values.subarray(lo, hi) })) }
  }, [doc, raw.data, by, axis, bucketUs, keep])
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())
  // the slider shows the time window set elsewhere (the lanes, the whole-trace strip; Esc clears it); a window the slider set
  // itself leaves the option alone, or each step of a drag would reset the chart under the pointer
  const winKey = win ? `${win.startTim}:${win.endTim}` : ''
  const sliderKey = useRef('') // the window the slider (or the wheel) set last
  const seenKey = useRef(winKey)
  const outerTurn = useRef(0) // counts the windows set elsewhere
  if (winKey !== seenKey.current) {
    seenKey.current = winKey
    if (winKey !== sliderKey.current) outerTurn.current++
  }
  const outer = outerTurn.current
  // the series with time, each with its shade (as the Overview's bar: its ranks, else the order here) and its total
  const shown = useMemo(() => {
    const nth = new Map<Role, number>()
    return data.series.filter((s) => s.values.some((v) => v > 0)).map((s) => {
      const k = nth.get(s.role) ?? 0
      nth.set(s.role, k + 1)
      const ev = s.key.startsWith('ev') ? Number(s.key.slice(2)) : -1
      const shade = ev >= 0 ? shades?.get(ev) ?? k : 0 // CPU, a class, the folded rest: the role's own colour
      return { ...s, shade, total: s.values.reduce((a, v) => a + v, 0) }
    })
  }, [data, shades])
  const legend = useMemo(() => {
    const at = (key: string) => (key === 'rest' ? Infinity : order?.get(key) ?? 1e9)
    return [...shown].sort((a, b) => at(a.key) - at(b.key) || b.total - a.total)
  }, [shown, order])
  const option = useMemo<EChartsOption>(() => {
    const series = shown.filter((s) => !hidden.has(s.key) || s.key === hlKey) // a highlighted series shows even when the legend hid it
    const colors = series.map((s) => roleShade(s.role, s.shade))
    const hl = hlKey === null ? null : series.find((s) => s.key === hlKey) ?? null
    const labels = data.starts.map((t) => (doc.wallOffsetUs ? fmtWall(doc.wallOf(t), doc.tzOffsetMin) : fmtDur(t - doc.span.firstTim)))
    const bucketSec = bucketUs / 1e6
    const lo = data.starts[0] ?? 0, all = data.starts.length * bucketUs
    const pc = (tim: number) => Math.min(100, Math.max(0, (100 * (tim - lo)) / all))
    // the window now (a legend click keeps the slider's own window); `outer` only decides when to look again
    const range = win && all > 0 ? { start: pc(win.startTim), end: pc(win.endTim) } : { start: 0, end: 100 }
    // in the Overview the plot is the lanes' plot column: the y axis labels in the label gutter, the slider under the plot
    const g = gutter ?? 0
    return {
      grid: gutter !== undefined ? { left: g, right: 0, top: 26, bottom: 52, containLabel: false } : { left: 8, right: 16, top: 26, bottom: 56, containLabel: true },
      legend: { show: false },
      tooltip: {
        trigger: 'axis',
        formatter: (params: unknown) => {
          const ps = params as { seriesName: string; value: number; axisValue: string; marker: string }[]
          const lines = ps.filter((p) => p.value > 0 && p.seriesName !== HL_MARK).map((p) => `${p.marker} ${escHtml(p.seriesName)} <b style="float:right;margin-left:1em">${(100 * p.value / bucketSec).toFixed(0)}%</b>`)
          return `<div>${escHtml(ps[0]?.axisValue)}</div>` + lines.join('<br>')
        },
      },
      xAxis: { type: 'category', data: labels, axisLabel: { hideOverlap: true } },
      yAxis: { type: 'value', name: '% of time busy', nameLocation: 'end', nameTextStyle: { align: 'right', padding: [0, 8, 0, 0] }, axisLabel: { formatter: (v: number) => `${Math.round((100 * v) / bucketSec)}%` }, max: bucketSec },
      dataZoom: [{ type: 'slider', height: 20, bottom: 6, ...(gutter !== undefined ? { left: g, right: 0 } : {}), ...range, brushSelect: true, borderColor: 'transparent', fillerColor: 'rgba(120,120,120,0.15)' }, { type: 'inside', ...range }],
      series: [
        ...series.map((s, i) => ({
          name: s.label, type: 'bar' as const, stack: 'time', barCategoryGap: '20%',
          itemStyle: { color: colors[i], borderColor: resolveVar('--surface-raised'), borderWidth: 1, opacity: hlKey !== null && s.key !== hlKey ? 0.22 : 1 },
          // the highlighted series: empty buckets left out, so its minimum height marks only where it has time
          ...(s.key === hlKey ? { barMinHeight: 3, data: Array.from(s.values, (v) => (v > 0 ? Math.round(v) / 1e6 : '-')) } : { data: Array.from(s.values, (v) => Math.round(v) / 1e6) }),
        })),
        ...(hl ? [{
          name: HL_MARK, type: 'scatter' as const, silent: true, clip: false, z: 5, symbol: 'triangle', symbolRotate: 180, symbolSize: 8, symbolOffset: [0, -8],
          itemStyle: { color: resolveVar('--ink') }, data: Array.from(hl.values, (v) => (v > 0 ? bucketSec : '-')),
        }] : []),
      ],
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, hidden, data.starts, doc, bucketUs, gutter, outer, hlKey])
  const events = useMemo(() => ({
    datazoom: (p: unknown) => {
      const z = p as { start?: number; end?: number; batch?: { start: number; end: number }[] }
      const start = z.batch?.[0]?.start ?? z.start ?? 0, end = z.batch?.[0]?.end ?? z.end ?? 100
      if (start <= 0 && end >= 100) { sliderKey.current = ''; actions.setWindow(null); return }
      // percent of the buckets shown: the axis' first bucket to the end of its last
      const lo = data.starts[0] ?? axis.base, span = data.starts.length * bucketUs
      const w = { startTim: Math.max(axis.base, lo + (span * start) / 100), endTim: Math.min(axis.base + axis.span, lo + (span * end) / 100) }
      sliderKey.current = `${w.startTim}:${w.endTim}`
      actions.setWindow(w)
    },
  }), [data.starts, bucketUs, axis.base, axis.span])
  if (raw.loading && data.starts.length === 0) return <p className="muted small"><Shimmer>loading…</Shimmer></p>
  if (raw.error) return <p className="callout">{raw.error}</p>
  if (data.starts.length === 0) return <p className="muted small">No time information.</p>
  const toggle = (key: string) => setHidden((h) => { const n = new Set(h); if (!n.delete(key)) n.add(key); return n })
  return (
    <>
      <div className="lane-legend chart-legend" role="group" aria-label={by === 'event' ? 'Series by event: click to hide or show' : 'Series by class: click to hide or show'}>
        {legend.map((s) => (
          <button key={s.key} type="button" className={'k' + (s.key === hlKey ? ' hl' : '')} aria-pressed={!hidden.has(s.key) || s.key === hlKey} onClick={() => toggle(s.key)} title={hidden.has(s.key) ? 'show' : 'hide'}>
            <i className="swatch" style={{ background: shadeCss(s.role, s.shade) }} />{s.label}
          </button>
        ))}
      </div>
      <Chart option={option} onEvents={events} />
    </>
  )
}
