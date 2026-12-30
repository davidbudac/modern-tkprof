import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import type { TraceDoc } from '../data/doc'
import type { ID } from '../data/types'
import { sessionLabel } from '../data/fileset'
import { fmtDur, fmtInt, fmtPct, fmtWall, preview } from '../data/format'
import { scopeOf, type Scope } from '../state/store'
import { scopeKey, useAxis } from '../data/scopedstmts'
import { useStore, useActions, useStoreApi } from '../state/session'
import { sourceOf, useSourceQuery } from '../data/source'
import { fitTicks, ticks } from '../data/scale'
import { useAxisFit } from '../components/useAxisFit'
import { Shimmer } from '../components/motion'
import { StmtLink } from '../components/StmtLink'
import { LineRef } from '../components/LineRef'
import { clockOffsetUs } from '../data/sessionlanes'
import { sessionsOf } from '../data/response'
import {
  closeTypeLabel, ledgerLanes, ledgerLayout, ledgerSum, ledgerQueryKeys, parseLabel, parseNote, topKind, LEDGER_LIMIT,
  type CursorLife, type CursorStmtStat, type LedgerLane, type LedgerMark, type LedgerOrder,
} from '../data/cursorlives'
import '../styles/timeline.css'
import '../styles/cursorledger.css'

const MAX_LANES = 40
const ROW_H = 20 // a sub-row of a lane
const PAD = 3 // above and below a lane's sub-rows
const HEAD_H = 22 // the axis and the gutters' heads
const R = 4 // a start cap's radius
const LIST_MAX = 8 // lives listed for a picked cell

const orders: { id: LedgerOrder; label: string; title: string }[] = [
  { id: 'time', label: 'first use', title: 'the statements with the most lives, in the order of their first life' },
  { id: 'lives', label: 'most lives', title: 'the statements with the most lives first' },
  { id: 'hard', label: 'most hard parses', title: 'the statements with the most hard parses first' },
]

/** The start of a life at (x, y), x its left edge: hollow (no PARSE call), light (soft parse), dark (hard); `tick` marks a hard parse, `miss` an EXEC miss. */
function StartCap({ x, y, parse, tick, miss }: { x: number; y: number; parse: number; tick?: boolean; miss?: boolean }) {
  const cx = x + R
  return (
    <>
      <circle className={`lg-start p${parse}`} cx={cx} cy={y} r={parse === 0 ? R - 0.75 : R} />
      {tick && <line className="lg-tick" x1={cx} x2={cx} y1={y - R - 1.5} y2={y - R - 5.5} />}
      {miss && <path className="lg-miss" d={`M${cx},${y + R + 1}l2.5,2.5l-2.5,2.5l-2.5,-2.5z`} />}
    </>
  )
}

/** The end of a life at (x, y), x its right edge: a square (hard close), a notch (put into the cache), a dot (already cached), a dashed stub (never closed). */
function EndCap({ x, y, close }: { x: number; y: number; close: number }) {
  if (close === 0) return <rect className="lg-end c0" x={x - 6} y={y - 5} width={6} height={10} />
  if (close === 1 || close === 2) return <path className="lg-end c1" d={`M${x - 6},${y - 5}H${x}L${x - 3},${y}L${x},${y + 5}H${x - 6}Z`} />
  if (close === 3) return <circle className="lg-end c3" cx={x - 3} cy={y} r={3} />
  return <line className="lg-end open" x1={x - 6} x2={x} y1={y} y2={y} />
}

/** A cap on its own, for the legend and the gutters' heads. */
function Glyph({ children, title }: { children: ReactNode; title?: string }) {
  return <svg className="lg-glyph" width={14} height={20} viewBox="0 0 14 20" aria-hidden={title ? undefined : true} role={title ? 'img' : undefined} aria-label={title}>{title && <title>{title}</title>}{children}</svg>
}
const startGlyph = (parse: number, title?: string) => <Glyph title={title}><StartCap x={3} y={10} parse={parse} tick={parse === 2} /></Glyph>
const endGlyph = (close: number, title?: string) => <Glyph title={title}>{close < 0 && <line className="lg-bar-line" x1={1} x2={7} y1={10} y2={10} />}<EndCap x={close < 0 ? 13 : 10} y={10} close={close} /></Glyph>

const closeWord = (t: number) => (t < 0 ? 'never closed in the trace' : `CLOSE type ${t}: ${closeTypeLabel[t]}`)
const num = (n: number, strong?: boolean) => <span className={n === 0 ? 'z' : strong ? 'hot' : undefined}>{fmtInt(n)}</span>

/** What is picked: the mark of this lane that holds the life starting at this line of this context. */
interface Pick { lane: string; ctx: ID; line: number }

/**
 * The Timeline's "by cursor": one lane per statement (the 40 with the most lives; the rest in one lane), each cursor life a bar
 * from its first call to its CLOSE with a cap at each end: how it was parsed, and what the CLOSE did with the cursor. Left
 * of a lane its lives and the three parse counts, right its closes by type; the line on top sums them. Lives too close to
 * stand apart are one density cell that splits as the window narrows. Drag sets the window; a click picks a life (its trace
 * line) or a cell (its lives). Only the lives of one tim clock are drawn.
 */
export function CursorLedger({ doc }: { doc: TraceDoc }) {
  const actions = useActions()
  const store = useStoreApi()
  const state = useStore((s) => s)
  const scope: Scope = scopeOf(state)
  const win = state.window
  const stmtSel = state.ledgerStmt !== null && doc.statements[state.ledgerStmt] ? state.ledgerStmt : null
  const [order, setOrder] = useState<LedgerOrder>('time')
  const [restOpen, setRestOpen] = useState(false)
  const [pick, setPick] = useState<Pick | null>(null)

  const source = sourceOf(doc)
  // the event filter is not part of the key: a life is whole or not there (the figure says so)
  const qk = ledgerQueryKeys(scopeKey({ window: scope.window, contexts: scope.contexts, events: null }), stmtSel)
  const q = useSourceQuery(source, qk.key,
    (signal) => (source.ready ? source.cursorLives(scope, { stmt: stmtSel ?? undefined, limit: LEDGER_LIMIT }, signal) : null), qk.keep)
  const lives = q.data
  // the answer of another window or selection, kept while this one loads: dimmed, said to be updating, and not to be picked from
  const stale = q.stale
  const ledger = useMemo(() => {
    if (!lives) return null
    const files = doc.file.files ?? []
    const sess = sessionsOf(doc).of
    return ledgerLanes(lives, { max: MAX_LANES, order, clockOf: (ctx) => files[doc.contexts[ctx]?.fileIdx ?? 0]?.clock ?? 0, sessionOf: (ctx) => sess[ctx] ?? -1 - ctx })
  }, [doc, lives, order])
  const rows = useMemo<LedgerLane[]>(() => (ledger ? (ledger.rest ? [...ledger.lanes, ledger.rest] : ledger.lanes) : []), [ledger])
  const sum = useMemo(() => (lives ? ledgerSum(lives.stmts) : null), [lives])

  const scoped = useAxis(doc) // the selected files' / sessions' range, else the whole trace
  // with lives of another tim clock left out, that range spans both clocks' tims: the drawn lives' own range is the axis
  const full = useMemo(() => (ledger && ledger.otherLives > 0 && ledger.to > ledger.from ? { base: ledger.from, span: ledger.to - ledger.from } : scoped), [scoped, ledger])
  // a window inside the range is the axis (as the other lanes zoom to it)
  const inRange = win && win.endTim > full.base && win.startTim < full.base + full.span ? win : null
  const base = inRange ? Math.max(inRange.startTim, full.base) : full.base
  const span = (inRange ? Math.min(inRange.endTim, full.base + full.span) : full.base + full.span) - base

  const axisFit = useAxisFit<HTMLDivElement>()
  const width = axisFit.width
  const layout = useMemo(() => ledgerLayout(rows, { from: base, to: base + span, width }), [rows, base, span, width])

  const offUs = clockOffsetUs(doc, ledger?.clock ?? 0)
  const tk = useMemo(() => ticks(span, 8), [span])
  const fine = tk.step < 1000
  const wall = (tim: number) => (offUs ? fmtWall(tim + offUs, doc.tzOffsetMin, { micros: fine }) : `+${fmtDur(tim - full.base)}`)
  const stamp = (tim: number) => (offUs ? fmtWall(tim + offUs, doc.tzOffsetMin, { micros: true }) : `+${fmtDur(tim - full.base)}`)
  const tickText = (t: number, i: number) => {
    if (!offUs) return `+${fmtDur(base + t - full.base)}`
    const s = fmtWall(base + t + offUs, doc.tzOffsetMin, { micros: fine })
    return i === 0 ? s : tk.step >= 1e6 ? s.slice(0, 8) : s
  }
  const x = (tim: number) => (100 * (tim - base)) / span

  // the picked mark: the one that holds the picked life now (a narrower axis splits a cell, the life stays picked)
  const picked = useMemo(() => {
    if (!pick || stale) return null
    const li = rows.findIndex((l) => l.key === pick.lane)
    const mark = li < 0 ? undefined : layout[li]?.marks.find((m) => m.lives.some((l) => l.line === pick.line && l.ctx === pick.ctx))
    return mark ? { lane: rows[li], li, mark } : null
  }, [pick, stale, rows, layout])
  // Esc drops the pick: after an open line viewer (the shell's Esc chain closes that), before the rest of the chain (the window)
  useEffect(() => {
    if (!picked) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !store.getState().lineViewer) { e.stopPropagation(); setPick(null) } }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [picked, store])

  // drag: the window; a click on a mark picks it; a click on empty space drops the pick, then the window
  const ref = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ x0: number; x1: number; hit: Pick | null } | null>(null)
  const [, repaint] = useState(0)
  const setDrag = (d: { x0: number; x1: number; hit: Pick | null } | null) => { dragRef.current = d; repaint((n) => n + 1) }
  const timAt = (clientX: number) => {
    const r = ref.current?.getBoundingClientRect()
    return r ? base + Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * span : base
  }
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || stale) return // marks of another scope: nothing to pick, and the axis is about to change
    const g = (e.target as Element).closest?.('[data-mark]')
    const lane = rows[Number(g?.getAttribute('data-lane') ?? -1)]
    const first = lane && layout[rows.indexOf(lane)]?.marks[Number(g?.getAttribute('data-mark'))]?.lives[0]
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* synthetic events have no active pointer */ }
    setDrag({ x0: e.clientX, x1: e.clientX, hit: lane && first ? { lane: lane.key, ctx: first.ctx, line: first.line } : null })
  }
  const onMove = (e: PointerEvent<HTMLDivElement>) => { const d = dragRef.current; if (d) setDrag({ ...d, x1: e.clientX }) }
  const onUp = () => {
    const d = dragRef.current
    if (!d) return
    setDrag(null)
    if (Math.abs(d.x1 - d.x0) < 4) {
      if (d.hit) setPick(d.hit)
      else if (pick) setPick(null)
      else if (store.getState().window) actions.setWindow(null)
      return
    }
    const a = timAt(Math.min(d.x0, d.x1)), b = timAt(Math.max(d.x0, d.x1))
    actions.setWindow(b - a < span * 0.999 ? { startTim: a, endTim: b } : null)
  }

  const filter = stmtSel !== null && (
    <span className="chip ledger-filter" title="only this statement's lives are shown">
      only <StmtLink doc={doc} id={stmtSel} />
      <button className="quiet" aria-label="Show every statement's lives" title="show every statement's lives" onClick={() => actions.setLedgerStmt(null)}>✕</button>
    </span>
  )
  if (!source.ready) return <p className="callout">No fact tables (<code>-facts=false</code>): no individual calls, so no cursor lives. Regenerate with facts or open with <code>mtkprof serve -facts=false</code>.</p>
  if (q.error) return <p className="callout">The cursor lives could not be read: {q.error}</p>
  if (lives === null) return <p className="callout">The cursor ledger needs the engine route <code>api/cursors/lives</code>, which this engine does not serve: update mtkprof.</p>
  if (!lives || !ledger || !sum) return <p className="muted small"><Shimmer>Cutting the calls into cursor lives…</Shimmer></p>
  if (lives.total === 0) {
    return (
      <p className="muted small ledger-empty">
        {stmtSel !== null ? <>No cursor life of {filter} {win ? 'in the window' : 'in the selection'}.</> : `No cursor lives ${win ? 'in the window' : 'in the selection'}: no PARSE, EXEC, FETCH or CLOSE call on a cursor number.`}
      </p>
    )
  }
  if (span <= 0) return <p className="muted small">No time information.</p>

  const drag = dragRef.current
  const dragRect = drag && ref.current ? (() => {
    const r = ref.current!.getBoundingClientRect()
    return { left: Math.max(0, Math.min(drag.x0, drag.x1) - r.left), width: Math.min(r.width, Math.abs(drag.x1 - drag.x0)) }
  })() : null
  const endLabel = wall(base + span)
  const tickLabels = fitTicks(tk.at.map((t, i) => ({ at: t / span, text: tickText(t, i), t })), endLabel, axisFit.width, axisFit.measure)
  const laneH = (i: number) => 2 * PAD + (layout[i]?.rows ?? 1) * ROW_H
  const plotH = HEAD_H + rows.reduce((a, _l, i) => a + laneH(i), 0)
  const anyOpen = sum.open > 0
  const closes = (s: CursorStmtStat) => <>{[0, 1, 2, 3].map((t) => <span key={t} className="n">{num(s.close[t])}</span>)}{anyOpen && <span className="n">{num(s.open)}</span>}</>
  const tip = (lane: LedgerLane, m: LedgerMark) => {
    const l = m.lives[0]
    const who = lane.stmt >= 0 ? doc.label(doc.statements[lane.stmt]) : `${fmtInt(new Set(m.lives.map((v) => v.stmt)).size)} statements`
    if (m.n > 1) {
      return `${fmtInt(m.n)} lives of ${who} from ${stamp(m.from)}\n` +
        `${fmtInt(m.parse[2])} hard parse${m.parse[2] === 1 ? '' : 's'}, ${fmtInt(m.parse[1])} soft, ${fmtInt(m.parse[0])} with no PARSE call\n` +
        `closes by type 0 / 1 / 2 / 3: ${m.close.map(fmtInt).join(' / ')}${m.open ? `, ${fmtInt(m.open)} never closed` : ''}\nclick: list them`
    }
    const st = doc.statements[l.stmt]
    return `${st ? doc.label(st) : '?'} · cursor #${l.number} · session ${sessionLabel(doc.contexts[l.ctx] ?? { sessionId: '', process: '' })}\n` +
      `${parseLabel[l.parse]}${l.parse ? ` ${fmtDur(l.parseUs)}` : ''}${l.execMiss ? ', the EXEC missed too' : ''} · ${fmtInt(l.execs)} EXEC · ${fmtInt(l.fetches)} FETCH · ${fmtInt(l.r)} row${l.r === 1 ? '' : 's'} · ${fmtDur(l.us)}\n` +
      `${closeWord(l.close)}\n${stamp(l.start)}, ${fmtDur(l.end - l.start)} · line ${fmtInt(l.line)} · click: its trace line`
  }

  return (
    <>
      <p className={'ledger-sum' + (stale ? ' stale' : '')} aria-label="Cursor lives in the selection" aria-busy={stale || undefined}>
        {stale && <span className="ledger-wait"><Shimmer>updating…</Shimmer></span>}
        <span title="the calls that make up these lives; XCTEND and the calls on cursor #0 belong to no life, so the trace has more"><b>{fmtInt(sum.lives)}</b> {sum.lives === 1 ? 'life' : 'lives'} in their {fmtInt(lives.calls)} {lives.calls === 1 ? 'call' : 'calls'}</span>
        <span><b>{fmtInt(sum.soft + sum.hard)}</b> PARSE calls, <b className={sum.hard ? 'hot' : undefined}>{fmtInt(sum.hard)}</b> hard</span>
        <span><b>{fmtInt(sum.noParse)}</b> ({fmtPct(sum.noParse, sum.lives)}) with no PARSE call</span>
        <span>closes: <b>{fmtInt(sum.close[0])}</b> hard · <b>{fmtInt(sum.close[1])}</b> put into the cache{sum.close[2] > 0 && <> · <b>{fmtInt(sum.close[2])}</b> in place of another</>} · <b>{fmtInt(sum.close[3])}</b> already cached{sum.open > 0 && <> · <b>{fmtInt(sum.open)}</b> never closed</>}</span>
        {sum.execMiss > 0 && <span title="19c repeats the miss of a hard PARSE on the first EXEC: much of a hard parse's cost is in that EXEC"><b>{fmtInt(sum.execMiss)}</b> EXEC {sum.execMiss === 1 ? 'call' : 'calls'} missed</span>}
        <span className="dim">{lives.maxExecs <= 1 ? 'no life has more than one execution' : `up to ${fmtInt(lives.maxExecs)} executions in one life`}{state.events ? ' · not narrowed by the event filter' : ''}</span>
      </p>
      <div className="lane-legend ledger-legend">
        <span role="list" aria-label="Marks" className="ledger-keys">
          <span className="k" role="listitem">{startGlyph(0)}no PARSE call</span>
          <span className="k" role="listitem">{startGlyph(1)}soft parse</span>
          <span className="k" role="listitem">{startGlyph(2)}hard parse</span>
          <span className="k" role="listitem"><Glyph><StartCap x={3} y={6} parse={1} miss /></Glyph>EXEC miss</span>
          <span className="k" role="listitem">{endGlyph(0)}hard close</span>
          <span className="k" role="listitem">{endGlyph(1)}put into the cursor cache</span>
          <span className="k" role="listitem">{endGlyph(3)}already cached</span>
          <span className="k" role="listitem">{endGlyph(-1)}never closed</span>
          <span className="k dim" role="listitem" title="lives that start within 16 px of each other are drawn as one cell: the caps most of them have, a tick when one was parsed hard; click it for the list, narrow the window to split it"><svg className="lg-glyph" width={16} height={20} aria-hidden><rect className="lg-bar cell" x={1} y={5} width={14} height={10} rx={2} /></svg>thick bar: several lives</span>
        </span>
        {filter}
        <span className="seg" role="group" aria-label="Lane order">
          {orders.map((o) => <button key={o.id} aria-pressed={order === o.id} onClick={() => setOrder(o.id)} title={o.title}>{o.label}</button>)}
        </span>
      </div>
      {lives.partial && (
        <p className="callout">{`The first ${fmtInt(lives.rows.length)} of ${fmtInt(lives.total)} lives are drawn (by start); the counts are of all. Set a window to see the later ones.`}</p>
      )}
      {ledger.otherLives > 0 && (
        <p className="callout">{`${fmtInt(ledger.otherLives)} ${ledger.otherLives === 1 ? 'life' : 'lives'} of ${fmtInt(ledger.otherSessions)} ${ledger.otherSessions === 1 ? 'session' : 'sessions'} on another tim clock ${ledger.otherLives === 1 ? 'is' : 'are'} counted but not drawn: the lanes show the clock with the most sessions, and tim values of two clocks do not compare. Select their files to see them.`}</p>
      )}
      <div className={'lanes curledger' + (q.loading ? ' stale' : '')} aria-busy={stale || undefined}>
        <div className="lanes-labels ledger-left">
          <div className="ledger-head" style={{ height: HEAD_H }}>
            <span className="t">statement</span>
            <span className="n" title="cursor lives: first call to CLOSE">lives</span>
            <span className="n">{startGlyph(0, 'lives with no PARSE call')}</span>
            <span className="n">{startGlyph(1, 'lives with a soft parse')}</span>
            <span className="n">{startGlyph(2, 'lives with a hard parse (the PARSE missed)')}</span>
          </div>
          {rows.map((l, i) => {
            const st = doc.statements[l.stmt]
            return (
              <div key={l.key} className="lane-label ledger-row" style={{ height: laneH(i) }}>
                {st
                  ? <><StmtLink doc={doc} id={l.stmt} /><span className="t dim" title={preview(st.text, 400)}>{preview(st.text, 60)}</span></>
                  : <button className="link t" aria-expanded={restOpen} onClick={() => setRestOpen(!restOpen)} title="the statements with fewer lives, together; click for the list">{`${restOpen ? '▾' : '▸'} ${fmtInt(l.members.length)} other statement${l.members.length === 1 ? '' : 's'}`}</button>}
                <span className="n" title={l.lives.length < l.stat.lives ? `${fmtInt(l.lives.length)} of them drawn` : undefined}>{fmtInt(l.stat.lives)}</span>
                <span className="n">{num(l.stat.noParse)}</span>
                <span className="n">{num(l.stat.soft)}</span>
                <span className="n">{num(l.stat.hard, true)}</span>
              </div>
            )
          })}
        </div>
        <div className="lanes-plot" ref={ref} style={{ height: plotH }}
          onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => setDrag(null)}>
          <div className="lanes-axis" ref={axisFit.ref} style={{ height: HEAD_H }}>
            {tickLabels.map((t) => <span key={t.t} style={{ left: `${x(base + t.t)}%` }} className={t.t === 0 ? 'first' : undefined}>{t.text}</span>)}
            <span className="last">{endLabel}</span>
          </div>
          <div className="lanes-grid" style={{ backgroundSize: `${(100 * tk.step) / span}% 100%` }} />
          {rows.map((l, i) => (
            <div key={l.key} className="lane" style={{ height: laneH(i) }}>
              {width > 0 && (
                <svg className="ledger-lane" width={width} height={laneH(i) - 1} aria-label={`cursor lives of ${l.stmt >= 0 ? doc.label(doc.statements[l.stmt]) : 'the other statements'}`}>
                  {layout[i].marks.map((m, k) => {
                    const y = PAD + m.row * ROW_H + ROW_H / 2
                    const cell = m.n > 1
                    const bh = cell ? Math.min(12, 5 + 2 * Math.log2(m.n)) : 3
                    const end = topKind(m.close, m.open)
                    const on = picked?.li === i && picked.mark === m
                    return (
                      <g key={k} className={'lg-mark' + (on ? ' on' : '')} data-lane={i} data-mark={k}>
                        <title>{tip(l, m)}</title>
                        <rect className="lg-hit" x={m.x0 - 2} y={y - ROW_H / 2} width={m.x1 - m.x0 + 4} height={ROW_H} rx={3} />
                        <rect className={'lg-bar' + (cell ? ' cell' : '')} x={m.x0 + R} y={y - bh / 2} width={Math.max(0, m.x1 - m.x0 - R - (end < 0 ? 6 : 3))} height={bh} rx={cell ? 2 : 0} />
                        <StartCap x={m.x0} y={y} parse={topKind(m.parse)} tick={m.parse[2] > 0} miss={m.execMiss > 0} />
                        <EndCap x={m.x1} y={y} close={end} />
                      </g>
                    )
                  })}
                </svg>
              )}
            </div>
          ))}
          {win && !drag && win.endTim > base && win.startTim < base + span && (win.startTim > base || win.endTim < base + span) && (
            <div className="brush" style={{ left: `${x(Math.max(base, win.startTim))}%`, width: `${x(Math.min(base + span, win.endTim)) - x(Math.max(base, win.startTim))}%` }}>
              <b>window {fmtDur(win.endTim - win.startTim)}</b>
            </div>
          )}
          {dragRect && dragRect.width > 3 && <div className="brush dragging" style={dragRect} />}
        </div>
        <div className="lanes-labels ledger-right">
          <div className="ledger-head" style={{ height: HEAD_H }}>
            <span className="n">{endGlyph(0, 'CLOSE type 0: hard close')}</span>
            <span className="n">{endGlyph(1, 'CLOSE type 1: put into the session cursor cache')}</span>
            <span className="n" title="CLOSE type 2: put into the session cursor cache in place of another">{endGlyph(2)}<sup>2</sup></span>
            <span className="n">{endGlyph(3, 'CLOSE type 3: already in the session cursor cache')}</span>
            {anyOpen && <span className="n">{endGlyph(-1, 'never closed in the trace')}</span>}
          </div>
          {rows.map((l, i) => <div key={l.key} className="lane-label ledger-row" style={{ height: laneH(i) }}>{closes(l.stat)}</div>)}
        </div>
      </div>
      {picked && <Picked doc={doc} lane={picked.lane} mark={picked.mark} stamp={stamp} onClose={() => setPick(null)}
        onZoom={() => { const pad = Math.max((picked.mark.to - picked.mark.from) * 0.5, 200); actions.setWindow({ startTim: picked.mark.from - pad, endTim: picked.mark.to + pad }) }} />}
      {restOpen && ledger.rest && !stale && (
        <div className="tbl-wrap ledger-rest">
          <table className="tbl">
            <thead><tr>
              <th>statement</th><th className="num">lives</th><th className="num">no PARSE</th><th className="num">soft</th><th className="num">hard</th>
              <th className="num">hard close</th><th className="num">put into cache</th><th className="num">in place of another</th><th className="num">already cached</th><th className="num">never closed</th><th />
            </tr></thead>
            <tbody>
              {ledger.rest.members.map((s) => (
                <tr key={s.stmt}>
                  <td className="clip"><StmtLink doc={doc} id={s.stmt} /> <span className="dim">{preview(doc.statements[s.stmt]?.text ?? '', 80)}</span></td>
                  <td className="num">{fmtInt(s.lives)}</td><td className="num">{num(s.noParse)}</td><td className="num">{num(s.soft)}</td><td className="num">{num(s.hard, true)}</td>
                  {s.close.map((n, t) => <td key={t} className="num">{num(n)}</td>)}<td className="num">{num(s.open)}</td>
                  <td><button className="link" onClick={() => actions.setLedgerStmt(s.stmt)} title="show only this statement's lives, in a lane of its own">only this</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

/** The picked mark in words: a life with its trace line, or a cell with its counts and its first lives. */
function Picked({ doc, lane, mark, stamp, onClose, onZoom }: { doc: TraceDoc; lane: LedgerLane; mark: LedgerMark; stamp: (tim: number) => string; onClose: () => void; onZoom: () => void }) {
  const line = (l: CursorLife) => <LineRef line={l.line} file={doc.fileOfCtx(l.ctx)} />
  const calls = (l: CursorLife) => `${l.parse ? 'PARSE · ' : ''}${fmtInt(l.execs)} EXEC${l.execMiss ? ' (missed)' : ''} · ${fmtInt(l.fetches)} FETCH`
  const close = <button className="quiet ledger-x" aria-label="Close" title="close (Esc)" onClick={onClose}>✕</button>
  if (mark.n === 1) {
    const l = mark.lives[0]
    return (
      <div className="ledger-pick" role="region" aria-label="The picked cursor life">
        <header><b>Cursor life</b> <StmtLink doc={doc} id={l.stmt} /> <span className="dim">cursor #{l.number} · session {sessionLabel(doc.contexts[l.ctx] ?? { sessionId: '', process: '' })}</span>{close}</header>
        <dl>
          <dt>From</dt><dd>{stamp(l.start)}, {fmtDur(l.end - l.start)} to its {l.close < 0 ? 'last call' : 'CLOSE'} · first call at {line(l)}</dd>
          <dt>Parse</dt><dd>{parseNote(l)}{l.parse > 0 && <>, {fmtDur(l.parseUs)} elapsed (its recursive SQL included)</>}</dd>
          <dt>Calls</dt><dd>{fmtInt(l.execs)} EXEC{l.execMiss > 0 && ' (it missed: mis > 0)'} · {fmtInt(l.fetches)} FETCH · {fmtInt(l.r)} row{l.r === 1 ? '' : 's'} · {fmtDur(l.us)} elapsed{l.parse > 0 && ' after the PARSE'}</dd>
          <dt>Close</dt><dd>{closeWord(l.close)}</dd>
        </dl>
      </div>
    )
  }
  const stmts = new Set(mark.lives.map((l) => l.stmt)).size
  return (
    <div className="ledger-pick" role="region" aria-label="The picked cursor lives">
      <header>
        <b>{fmtInt(mark.n)} cursor lives</b> {lane.stmt >= 0 ? <StmtLink doc={doc} id={lane.stmt} /> : <span>of {fmtInt(stmts)} statement{stmts === 1 ? '' : 's'}</span>}
        <span className="dim">{stamp(mark.from)}, within {fmtDur(mark.to - mark.from)}</span>
        <button onClick={onZoom} title="set the time window to these lives: the cell splits">Window to these</button>{close}
      </header>
      <dl>
        <dt>Parse</dt><dd>{fmtInt(mark.parse[2])} hard · {fmtInt(mark.parse[1])} soft · {fmtInt(mark.parse[0])} with no PARSE call{mark.execMiss > 0 && ` · ${fmtInt(mark.execMiss)} EXEC missed`}</dd>
        <dt>Close</dt><dd>{fmtInt(mark.close[0])} hard · {fmtInt(mark.close[1])} put into the cache{mark.close[2] > 0 && ` · ${fmtInt(mark.close[2])} in place of another`} · {fmtInt(mark.close[3])} already cached{mark.open > 0 && ` · ${fmtInt(mark.open)} never closed`}</dd>
      </dl>
      <table className="tbl ledger-list">
        <thead><tr>{lane.stmt < 0 && <th>statement</th>}<th>start</th><th>parse</th><th>calls</th><th className="num">rows</th><th className="num">elapsed</th><th>close</th><th>trace</th></tr></thead>
        <tbody>
          {mark.lives.slice(0, LIST_MAX).map((l) => (
            <tr key={`${l.ctx}:${l.line}`}>
              {lane.stmt < 0 && <td><StmtLink doc={doc} id={l.stmt} /></td>}
              <td className="tabular">{stamp(l.start)}</td><td>{parseLabel[l.parse]}{l.parse > 0 && ` ${fmtDur(l.parseUs)}`}</td><td>{calls(l)}</td>
              <td className="num">{fmtInt(l.r)}</td><td className="num">{fmtDur(l.parseUs + l.us)}</td><td>{l.close < 0 ? 'never closed' : `type ${l.close}`}</td><td>{line(l)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {mark.n > LIST_MAX && <p className="muted small">{`and ${fmtInt(mark.n - LIST_MAX)} more: narrow the window to these to see each.`}</p>}
    </div>
  )
}
