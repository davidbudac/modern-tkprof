// Client gaps (data/gaps2.ts): the pauses between database calls as a spectrum by length on a log axis, above the user experiences
// of the Sessions view. Bars: the time the gaps of a bin hold, and under them their count (Time | Count swaps the two), coloured by
// the call the client had just been answered. The think-time cut of the experiences is a marker on the axis that can be dragged.
// Under the figure the longest gaps, each with its trace line; a click on a bar lists that bin's.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import type { TraceDoc } from '../data/doc'
import { sourceOf, useSourceQuery } from '../data/source'
import { useActions, useStore } from '../state/session'
import { scopeKey, useScope } from '../data/scopedstmts'
import { binRange, logX } from '../data/logscale'
import {
  binRows, caughtBy, cutLabel, FOLD_UNDER, gapAfter, gapClockOffsetUs, gapsOpen, stmtColour, STMT_SHADES, gapAxis, gapBars, gapMedians, gapModes, placeLabels, roundCut, shareLabel, spectrum, stepCut, usAtX,
  DEFAULT_GAP_ROWS, NO_CALL, NO_CALL_STMT, OTHER_STMT, ROWS_BUCKET_LABELS, type GapColour, type GapMode, type GapRow, type Gaps,
} from '../data/gaps2'
import { CATEGORICAL } from '../data/blocklayout'
import { groupOf } from '../data/callkinds'
import { fmtDur, fmtInt, fmtWall, preview } from '../data/format'
import { callKindName } from '../data/types'
import { sessionLabel } from '../data/fileset'
import { DataTable, type Column } from '../components/DataTable'
import { LineRef } from '../components/LineRef'
import { StmtLink } from '../components/StmtLink'
import '../styles/clientgaps.css'

/** The statements named in the legend when the bars are coloured by statement; the rest are counted. */
const LEGEND_STMTS = 6

// the figure, in px
const PAD_L = 64, PAD_R = 14
const FLAG_H = 18, LINE_H = 14, LABEL_LINES = 3, LABEL_GAP = 6, BRACKET_H = 9
const MAIN_H = 150, STRIP_GAP = 22, STRIP_H = 34, AXIS_H = 34
const CHAR_W = 6.3 // of the labels' 11.5 px text: an estimate that errs wide

const COLOURS: { id: GapColour; label: string; title: string }[] = [
  { id: 'rows', label: 'Rows', title: 'the rows of the call before the gap: what the client had to take in' },
  { id: 'kind', label: 'Call', title: 'the kind of the call before the gap: PARSE, EXEC, FETCH, CLOSE' },
  { id: 'stmt', label: 'Statement', title: 'the statement of the call before the gap' },
]

/** The fill of a part: a colour of the theme, or null for "no earlier call" (hatched). */
function fillOf(colour: GapColour, key: number, rank: Map<number, number>): string | null {
  if (colour === 'rows') return key === NO_CALL ? null : `var(--cg-r${key})`
  if (colour === 'kind') return key === NO_CALL ? null : `var(--c-phase-${groupOf(key)})`
  if (key === NO_CALL_STMT) return null
  const k = rank.get(key)
  if (key === OTHER_STMT || k === undefined) return 'var(--c-idle)'
  const c = stmtColour(k, CATEGORICAL.length)
  if (!c) return 'var(--c-idle)' // past the palette: drawn as the other statements
  const token = `var(${CATEGORICAL[c.hue]})`
  return c.shade ? `color-mix(in srgb, ${token} ${100 - 20 * c.shade}%, var(--surface-raised))` : token
}

const plural = (n: number, one: string) => `${fmtInt(n)} ${one}${n === 1 ? '' : 's'}`
const range = (from: number, to: number) => (from === to ? fmtDur(from) : `${fmtDur(from)} to ${fmtDur(to)}`)

/** The three lines of a mode's label. */
function modeLines(doc: TraceDoc, g: Gaps, m: GapMode): string[] {
  const med = gapMedians(g, m), after = gapAfter(g, m)
  const lines = [`${plural(m.n, 'gap')} · ${shareLabel(m.share)} of gap time`, range(m.minUs, m.maxUs) + (med && m.n > 1 ? ` · median ${fmtDur(med.us)}` : '')]
  if (after) {
    const st = after.stmt >= 0 ? doc.statements[after.stmt] : undefined
    const what = after.kind < 0 ? 'no earlier call' : `after ${callKindName[after.kind] ?? 'a call'}${st ? ` of ${doc.label(st)}` : ''}`
    lines.push(`${after.n === m.n ? '' : `${fmtInt(after.n)} `}${what}${med?.rows != null ? ` · ${m.n > 1 ? 'median ' : ''}${fmtInt(med.rows)} row${med.rows === 1 ? '' : 's'}` : ''}`)
  }
  return lines
}

export function ClientGaps({ doc }: { doc: TraceDoc }) {
  const actions = useActions()
  const thinkUs = useStore((s) => s.thinkUs)
  const eventFilter = useStore((s) => !!s.events)
  const scope = useScope(doc)
  const source = sourceOf(doc)
  const key = scopeKey({ window: scope.window, contexts: scope.contexts, events: null })
  const q = useSourceQuery(source, `gaps:${key}`, (signal) => (source.ready ? source.gaps(scope, DEFAULT_GAP_ROWS, undefined, signal) : null), 'gaps')
  const g = q.data ?? null

  const [measure, setMeasure] = useState<'us' | 'n'>('us')
  const [colour, setColour] = useState<GapColour>('rows')
  const [bin, setBin] = useState<number | null>(null)
  const [shown, setShown] = useState(false) // the figure of a handful of gaps, asked for
  const [dragUs, setDragUs] = useState<number | null>(null)
  const [width, setWidth] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const barRefs = useRef(new Map<number, SVGGElement>())
  const grab = useRef(0) // px from the cut's line to where the pointer took it
  const hatch = useId()

  const open = !!g && gapsOpen(g.n, shown)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(Math.floor(el.clientWidth)))
    ro.observe(el)
    setWidth(Math.floor(el.clientWidth))
    return () => ro.disconnect()
  }, [open, g === null])
  useEffect(() => { setBin(null); setShown(false) }, [key]) // a bin of another scope's spectrum is not this one's, nor is its Show

  const sp = useMemo(() => (g ? spectrum(g, colour) : null), [g, colour])
  const modes = useMemo(() => (g ? gapModes(g) : []), [g])
  const axis = useMemo(() => (sp ? gapAxis(sp, thinkUs) : null), [sp, thinkUs])
  const rank = useMemo(() => new Map((g?.stmts ?? []).map((s, k) => [s, k])), [g])
  const plotW = Math.max(0, width - PAD_L - PAD_R)
  const labels = useMemo(() => {
    if (!g || !axis || plotW <= 0) return { rows: 0, list: [] as { m: GapMode; lines: string[]; left: number; row: number; w: number; mid: number; x0: number; x1: number }[] }
    const x = (us: number) => logX(us, axis.minUs, axis.maxUs, plotW)
    const texts = modes.map((m) => modeLines(doc, g, m))
    const boxes = modes.map((m, k) => {
      const x0 = x(binRange(m.fromBin)[0]), x1 = x(binRange(m.toBin)[1])
      return { x0, x1, mid: (x0 + x1) / 2, w: Math.min(plotW, Math.ceil(Math.max(...texts[k].map((t) => t.length)) * CHAR_W)) }
    })
    const placed = placeLabels(boxes.map((b) => ({ x: b.mid, w: b.w })), plotW)
    return { rows: placed.reduce((n, p) => Math.max(n, p.row + 1), 0), list: modes.map((m, k) => ({ m, lines: texts[k], ...boxes[k], ...placed[k] })) }
  }, [doc, g, modes, axis, plotW])
  const main = useMemo(() => (sp && axis && plotW > 0 ? gapBars(sp, axis, plotW, MAIN_H, measure) : null), [sp, axis, plotW, measure])
  const strip = useMemo(() => (sp && axis && plotW > 0 ? gapBars(sp, axis, plotW, STRIP_H, measure === 'us' ? 'n' : 'us', 1) : null), [sp, axis, plotW, measure])

  // the table: the longest gaps, or the longest of the bin picked (asked for: the rows of the figure hold only the longest of all)
  const binQ = useSourceQuery(source, `gaps:${key}|bin${bin ?? ''}`, (signal) => (source.ready && bin !== null ? source.gaps(scope, DEFAULT_GAP_ROWS, bin, signal) : null), 'gapsbin')
  const picked = useMemo(() => (g && bin !== null ? binRows(g, bin, binQ) : null), [g, bin, binQ.data, binQ.stale, binQ.loading, binQ.error]) // eslint-disable-line react-hooks/exhaustive-deps
  const rows = picked ? picked.rows : g?.top ?? []
  const inBin = bin !== null ? sp?.bins.find((b) => b.bin === bin) : undefined

  // a set of files can be on several clocks: a gap's time is read on its own file's
  const offs = useMemo(() => doc.contexts.map((_, c) => gapClockOffsetUs(doc, c)), [doc])
  const startOf = (r: GapRow) => r.tim - r.ela + (offs[r.ctx] ?? 0)
  const wall = (r: GapRow) => (offs[r.ctx] ? fmtWall(startOf(r), doc.tzOffsetMin, { micros: false }) : `+${fmtDur(r.tim - r.ela - doc.span.firstTim)}`)
  const multiCtx = doc.contexts.length > 1
  const multiEvent = (g?.events.length ?? 0) > 1
  const cols = useMemo<Column<GapRow>[]>(() => [
    { key: 'ela', header: 'Gap', align: 'end', render: (r) => fmtDur(r.ela), sort: (r) => r.ela, bar: true, width: '7rem' },
    { key: 'start', header: 'From', title: 'when the gap began: the client had its answer', render: (r) => wall(r), sort: startOf },
    ...(multiEvent ? [{ key: 'event', header: 'Waiting for', className: 'clip', render: (r: GapRow) => doc.events[r.event]?.name ?? '–', sort: (r: GapRow) => doc.events[r.event]?.name ?? '' }] : []),
    { key: 'kind', header: 'After', title: 'the call before the gap: the last top-level call of the session before it', render: (r) => (r.kind < 0 ? <span className="dim">no earlier call</span> : callKindName[r.kind] ?? r.kind), sort: (r) => r.kind },
    { key: 'rows', header: 'Rows', title: 'the rows of that call', align: 'end', render: (r) => (r.kind < 0 ? <span className="dim">–</span> : fmtInt(r.r)), sort: (r) => (r.kind < 0 ? -1 : r.r) },
    { key: 'stmt', header: 'Statement', className: 'clip', render: (r) => (r.stmt >= 0 && doc.statements[r.stmt] ? <><StmtLink doc={doc} id={r.stmt} /> {preview(doc.statements[r.stmt].text, 80)}</> : <span className="dim">–</span>), sort: (r) => r.stmt },
    ...(multiCtx ? [{ key: 'sess', header: 'Session', className: 'clip', render: (r: GapRow) => { const c = doc.contexts[r.ctx]; return c ? `${sessionLabel(c)}${c.module ? ` · ${c.module}` : ''}` : '–' }, sort: (r: GapRow) => r.ctx }] : []),
    { key: 'call', header: 'Call line', align: 'end', render: (r) => (r.prevLine > 0 ? <LineRef line={r.prevLine} file={doc.fileOfCtx(r.ctx)} bare /> : <span className="dim">–</span>), sort: (r) => doc.fileOfCtx(r.ctx) * 1e9 + r.prevLine },
    { key: 'line', header: 'Line', title: 'the WAIT line of the gap', align: 'end', render: (r) => <LineRef line={r.line} file={doc.fileOfCtx(r.ctx)} bare />, sort: (r) => doc.fileOfCtx(r.ctx) * 1e9 + r.line },
  ], [doc, multiCtx, multiEvent, offs]) // eslint-disable-line react-hooks/exhaustive-deps

  const head = (hint: string, tools?: ReactNode) => (
    <header><h2>Client gaps</h2><span className="hint" title="the idle waits between two calls of a session; the waits of parallel execution servers attached to a coordinator in the selection are not counted">{hint}</span>{tools && <span className="tools">{tools}</span>}</header>
  )
  const what = 'the pauses between database calls, by length'
  if (!source.ready) {
    return <section className="section cg">{head(what)}<p className="callout">No fact tables (<code>-facts=false</code>): no client gaps. Regenerate with facts or open with <code>mtkprof serve -facts=false</code>.</p></section>
  }
  if (q.error) return <section className="section cg">{head(what)}<p className="muted small">Client gaps unavailable: {q.error}</p></section>
  if (!g) {
    return <section className="section cg">{head(what)}<p className="muted small">{q.loading ? 'Finding the gaps…' : 'Client gaps are not available: this engine does not answer them (it is older than this view).'}</p></section>
  }
  const names = g.events.map((e) => doc.events[e.event]?.name ?? `event ${e.event}`)
  const eventsNote = names.length === 1 ? `all ${names[0]}` : names.length > 1 ? g.events.map((e, k) => `${names[k]} ${fmtInt(e.n)}`).join(', ') : ''
  const summary = `${plural(g.n, 'gap')} · ${fmtDur(g.us)} between calls${eventsNote ? ` · ${eventsNote}` : ''}${eventFilter ? ' · not narrowed by the event filter' : ''}`
  if (g.n === 0) {
    return <section className="section cg">{head(what)}<p className="muted small">No gap in this selection: no idle wait between two calls{eventFilter ? ' (the event filter does not narrow them)' : ''}. A trace without waits (level 1 or 4) has none.</p></section>
  }
  if (!open) {
    return (
      <section className="section cg">
        {head(`${summary} · too few for a spectrum`, <button onClick={() => setShown(true)} aria-expanded={false}>Show</button>)}
      </section>
    )
  }

  // ---- the figure ----
  const labelsH = labels.rows * (LABEL_LINES * LINE_H + LABEL_GAP)
  const yMain = FLAG_H + labelsH + BRACKET_H
  const yStrip = yMain + MAIN_H + STRIP_GAP
  const yAxis = yStrip + STRIP_H
  const height = yAxis + AXIS_H
  const cut = dragUs ?? thinkUs
  const caught = caughtBy(g, cut)
  const xOf = (us: number) => (axis ? logX(us, axis.minUs, axis.maxUs, plotW) : 0)
  const cutX = xOf(cut)
  const cutText = caught.n === 0 ? `think-time cut ${cutLabel(cut)} · no gap at or above`
    : `think-time cut ${cutLabel(cut)} · ${caught.exact ? '' : 'about '}${plural(caught.n, 'gap')}, ${fmtDur(caught.us)} at or above`
  const flagEnd = cutX + 8 + cutText.length * CHAR_W > plotW
  const longest = g.top[0]?.ela ?? 0
  const lastBarEnd = main && main.bars.length ? main.bars[main.bars.length - 1].x + main.bars[main.bars.length - 1].w : 0
  const fmtMain = (v: number) => (measure === 'us' ? (v === 0 ? '0' : cutLabel(v)) : fmtInt(v))

  const plotX = (clientX: number) => clientX - (box.current?.getBoundingClientRect().left ?? 0) - PAD_L
  const usAt = (clientX: number) => {
    if (!box.current || !axis) return thinkUs
    // inside the axis, so that the axis does not have to grow under the pointer
    return Math.min(roundCut(axis.maxUs * 0.99), Math.max(axis.minUs, roundCut(usAtX(plotX(clientX) - grab.current, axis, plotW))))
  }
  const onCutDown = (e: PointerEvent<SVGGElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* synthetic events have no active pointer */ }
    e.currentTarget.focus()
    // taken where it is: the cut moves only as far as the pointer does
    grab.current = axis ? plotX(e.clientX) - logX(thinkUs, axis.minUs, axis.maxUs, plotW) : 0
    setDragUs(thinkUs)
  }
  const onCutMove = (e: PointerEvent<SVGGElement>) => { if (dragUs !== null) setDragUs(usAt(e.clientX)) }
  const onCutUp = () => {
    if (dragUs === null) return
    setDragUs(null)
    if (dragUs !== thinkUs) actions.setThink(dragUs) // the experiences below are cut again
  }
  const onCutKey = (e: KeyboardEvent<SVGGElement>) => {
    if (e.key === 'Escape' && dragUs !== null) { e.stopPropagation(); setDragUs(null); return }
    const dir = e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -1 : e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : 0
    if (!dir || !axis) return
    e.preventDefault()
    actions.setThink(Math.min(roundCut(axis.maxUs * 0.99), Math.max(axis.minUs, stepCut(thinkUs, dir))))
  }
  const pick = (b: number) => setBin((cur) => (cur === b ? null : b))
  const onBarKey = (e: KeyboardEvent<SVGGElement>, b: number) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(b); return }
    if (e.key === 'Escape' && bin !== null) { e.stopPropagation(); setBin(null); return }
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    const list = main?.bars ?? [], k = list.findIndex((x) => x.bin === b)
    const to = list[k + (e.key === 'ArrowLeft' ? -1 : 1)]
    if (to) { e.preventDefault(); barRefs.current.get(to.bin)?.focus() }
  }
  const firstBar = main?.bars[0]?.bin
  const binText = (b: number) => { const [from, to] = binRange(b); return `${cutLabel(from)} to ${cutLabel(to)}` }

  const legendKeys = sp?.keys ?? []
  // by statement: the first few by name, the rest counted, then the other statements and the gaps with no earlier call
  const byStmt = colour === 'stmt'
  const named = byStmt ? legendKeys.filter((k) => k.key >= 0).slice(0, LEGEND_STMTS) : legendKeys
  const moreStmts = byStmt ? legendKeys.filter((k) => k.key >= 0).slice(LEGEND_STMTS) : []
  const tail = byStmt ? legendKeys.filter((k) => k.key < 0) : []
  const palette = CATEGORICAL.length * STMT_SHADES
  const greyStmts = byStmt ? legendKeys.filter((k) => k.key >= 0 && (rank.get(k.key) ?? Infinity) >= palette).length : 0
  const keyLabel = (k: number) => {
    if (colour === 'rows') return k === NO_CALL ? 'no earlier call' : ROWS_BUCKET_LABELS[k] ?? `bucket ${k}`
    if (colour === 'kind') return k === NO_CALL ? 'no earlier call' : callKindName[k] ?? `kind ${k}`
    return k === NO_CALL_STMT ? 'no earlier call' : 'other statements'
  }
  const swatch = (k: number) => { const f = fillOf(colour, k, rank); return <i className={'swatch' + (f ? '' : ' cg-none')} style={f ? { background: f } : undefined} /> }

  return (
    <section className={'section cg' + (q.stale || q.loading ? ' stale' : '')}>
      {head(summary, <>
        <span className="seg" role="group" aria-label="Bar height">
          <button aria-pressed={measure === 'us'} onClick={() => setMeasure('us')} title="the bars: the time the gaps of a bin hold; under them their count">Time</button>
          <button aria-pressed={measure === 'n'} onClick={() => setMeasure('n')} title="the bars: the number of gaps of a bin; under them the time they hold">Count</button>
        </span>
        <span className="seg" role="group" aria-label="Colour by">
          {COLOURS.map((c) => <button key={c.id} aria-pressed={colour === c.id} onClick={() => setColour(c.id)} title={c.title}>{c.label}</button>)}
        </span>
        {g.n < FOLD_UNDER && <button onClick={() => setShown(false)} aria-expanded>Hide</button>}
      </>)}
      <div className="cg-legend">
        <span className="cg-legend-t">{colour === 'rows' ? 'rows of the call before the gap' : colour === 'kind' ? 'the call before the gap' : 'statement of the call before the gap'}</span>
        {named.map((k) => (
          <span key={k.key} className="cg-key">{swatch(k.key)}{byStmt ? <StmtLink doc={doc} id={k.key} /> : keyLabel(k.key)} <span className="cg-n">{fmtInt(k.n)}</span></span>
        ))}
        {moreStmts.length > 0 && <span className="cg-key" title={`the ${fmtInt(palette)} statements with the most gap time have a colour each`}>{plural(moreStmts.length, 'more statement')} <span className="cg-n">{fmtInt(moreStmts.reduce((n, k) => n + k.n, 0))}</span>{greyStmts > 0 && <span className="cg-n"> · a colour each for the first {fmtInt(palette)}, the other {fmtInt(greyStmts)} grey</span>}</span>}
        {tail.map((k) => <span key={k.key} className="cg-key">{swatch(k.key)}{keyLabel(k.key)} <span className="cg-n">{fmtInt(k.n)}</span></span>)}
      </div>
      <div className="cg-fig" ref={box}>
        {axis && main && strip && plotW > 0 && (
          <svg className="cg-svg" width={width} height={height} role="group" aria-label={`Client gaps by length: ${summary}`}>
            <defs>
              <pattern id={hatch} width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <rect width="4" height="4" className="cg-hatch-bg" /><rect width="1.5" height="4" className="cg-hatch" />
              </pattern>
            </defs>
            <g transform={`translate(${PAD_L},0)`}>
              {/* the scales */}
              {main.ticks.map((t) => (
                <g key={t.v}>
                  <line className={t.v === 0 ? 'cg-base' : 'cg-grid'} x1={0} x2={plotW} y1={yMain + t.y} y2={yMain + t.y} />
                  <text className="cg-tick" x={-6} y={yMain + t.y} textAnchor="end" dominantBaseline="middle">{fmtMain(t.v)}</text>
                </g>
              ))}
              <text className="cg-cap" transform={`translate(${-PAD_L + 11},${yMain + MAIN_H / 2}) rotate(-90)`} textAnchor="middle">{measure === 'us' ? 'time in the gaps, per bin' : 'gaps per bin'}</text>
              <line className="cg-base" x1={0} x2={plotW} y1={yStrip + STRIP_H} y2={yStrip + STRIP_H} />
              <text className="cg-cap" x={-PAD_L + 2} y={yStrip - 6}>{measure === 'us' ? `gaps per bin · the fullest ${fmtInt(Math.max(...strip.bars.map((b) => b.n)))}` : `time in the gaps, per bin · the fullest ${fmtDur(Math.max(...strip.bars.map((b) => b.us)))}`}</text>
              {axis.ticks.map((t) => {
                const x = xOf(t.us)
                return (
                  <g key={t.us}>
                    <line className="cg-grid v" x1={x} x2={x} y1={yMain} y2={yAxis} />
                    <line className="cg-base" x1={x} x2={x} y1={yAxis} y2={yAxis + 4} />
                    <text className="cg-tick" x={x} y={yAxis + 15} textAnchor={x < 16 ? 'start' : x > plotW - 16 ? 'end' : 'middle'}>{t.label}</text>
                  </g>
                )
              })}
              <text className="cg-cap" x={plotW} y={yAxis + 30} textAnchor="end">gap length · log scale, 10 bins per decade</text>

              {/* the bars: time (or count), and the other under them */}
              {[{ bars: strip.bars, y0: yStrip, h: STRIP_H, small: true }, { bars: main.bars, y0: yMain, h: MAIN_H, small: false }].map(({ bars, y0, h, small }) => (
                <g key={small ? 's' : 'm'} transform={`translate(0,${y0})`}>
                  {bars.map((b) => (
                    <g key={b.bin} className={'cg-bar' + (bin !== null && bin !== b.bin ? ' dim' : '') + (bin === b.bin ? ' sel' : '')}
                      ref={small ? undefined : (el) => { if (el) barRefs.current.set(b.bin, el); else barRefs.current.delete(b.bin) }}
                      role={small ? undefined : 'button'} tabIndex={small ? undefined : (bin ?? firstBar) === b.bin ? 0 : -1} aria-pressed={small ? undefined : bin === b.bin}
                      aria-label={small ? undefined : `${binText(b.bin)}: ${plural(b.n, 'gap')}, ${fmtDur(b.us)}`}
                      onClick={() => pick(b.bin)} onKeyDown={small ? undefined : (e) => onBarKey(e, b.bin)}>
                      <title>{`${binText(b.bin)}: ${plural(b.n, 'gap')}, ${fmtDur(b.us)} · click: list them`}</title>
                      <rect className="cg-hit" x={b.x - 0.5} y={0} width={b.w + 1} height={h} />
                      {b.segs.map((s) => { const f = fillOf(colour, s.key, rank); return <rect key={s.key} className="cg-seg" x={b.x} y={s.y} width={b.w} height={Math.max(0.5, s.h)} style={{ fill: f ?? `url(#${hatch})` }} /> })}
                      {bin === b.bin && <rect className="cg-ring" x={b.x - 1.5} y={b.y - 1.5} width={b.w + 3} height={b.h + 3} />}
                    </g>
                  ))}
                </g>
              ))}
              {cut > longest && cutX - lastBarEnd > 190 && <text className="cg-note" x={(lastBarEnd + cutX) / 2} y={yMain + MAIN_H / 2} textAnchor="middle">no gap longer than {fmtDur(longest)}</text>}

              {/* the think-time cut */}
              <g className={'cg-cut' + (dragUs !== null ? ' drag' : '')} role="slider" tabIndex={0} aria-label="Think-time cut of the user experiences" aria-orientation="horizontal"
                aria-valuemin={axis.minUs} aria-valuemax={axis.maxUs} aria-valuenow={cut} aria-valuetext={cutText}
                onPointerDown={onCutDown} onPointerMove={onCutMove} onPointerUp={onCutUp} onPointerCancel={() => setDragUs(null)} onKeyDown={onCutKey}>
                <title>the think time that separates two user experiences: drag, or the arrow keys</title>
                <line className="cg-cut-line" x1={cutX} x2={cutX} y1={FLAG_H - 2} y2={yAxis} />
                <rect className="cg-cut-grip" x={cutX - 4} y={yMain + MAIN_H / 2 - 11} width={8} height={22} rx={2} />
                <rect className="cg-hit" x={cutX - 8} y={0} width={16} height={yAxis} />
                <text className="cg-flag" x={flagEnd ? cutX - 6 : cutX + 6} y={FLAG_H - 6} textAnchor={flagEnd ? 'end' : 'start'}>{cutText}</text>
              </g>

              {/* the modes, over the cut's line: their text has a halo */}
              {labels.list.map(({ m, lines, left, row, w, mid, x0, x1 }) => {
                const top = FLAG_H + (labels.rows - 1 - row) * (LABEL_LINES * LINE_H + LABEL_GAP)
                const by = yMain - 4, lx = Math.min(left + w - 6, Math.max(left + 6, mid))
                return (
                  <g key={m.fromBin} className="cg-mode">
                    <path className="cg-bracket" d={`M${x0},${by + 4}V${by}H${x1}V${by + 4}`} />
                    <path className="cg-leader" d={`M${mid},${by}V${by - 3}L${lx},${top + LABEL_LINES * LINE_H + 1}`} />
                    {lines.map((t, i) => <text key={i} className={'cg-label' + (i === 0 ? ' b' : '')} x={left} y={top + (i + 1) * LINE_H - 3}>{t}</text>)}
                  </g>
                )
              })}
            </g>
          </svg>
        )}
      </div>
      <div className="cg-sub">
        <b>{bin === null ? 'Longest gaps' : `Gaps of ${binText(bin)}`}</b>
        <span className="hint">
          {bin === null
            ? (g.top.length < g.n ? `the ${fmtInt(g.top.length)} longest of ${fmtInt(g.n)}` : `all ${fmtInt(g.n)}`) + ' · click a bar: the gaps of that bin'
            : `${plural(inBin?.n ?? rows.length, 'gap')}, ${fmtDur(inBin?.us ?? 0)}${picked?.state === 'loading' ? ' · finding them…' : picked?.state === 'error' ? ` · their list could not be read (${binQ.error}): ${rows.length ? `the ${fmtInt(rows.length)} among the longest of all` : 'none is among the longest of all'}` : rows.length < (inBin?.n ?? 0) ? ` · the ${fmtInt(rows.length)} longest listed` : ''}`}
        </span>
        {bin !== null && <button className="cg-clear" onClick={() => setBin(null)} title="list the longest gaps of every bin (Esc on a bar)">All bins</button>}
      </div>
      <DataTable label={bin === null ? 'Longest client gaps' : `Client gaps of ${binText(bin)}`} columns={cols} rows={rows} rowKey={(r) => `${r.ctx}:${r.line}`}
        defaultSort={{ key: 'ela', dir: 'desc' }} maxHeight="32dvh" rowHeight={28}
        empty={picked?.state === 'loading' ? 'Finding the gaps of this bin…' : picked?.state === 'error' ? `The gaps of this bin could not be read: ${binQ.error}` : 'No gap in this bin'} />
    </section>
  )
}
