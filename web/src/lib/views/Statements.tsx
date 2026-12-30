import { useConsoleLayout } from './consoleLayout'
import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { TraceDoc } from '../data/doc'
import { StmtLink } from '../components/StmtLink'
import { OptMark } from '../components/OptMark'
import { DumpMark } from '../components/DumpMark'
import type { StmtStats } from '../data/types'
import { fmtDur, fmtInt, fmtPct, fmtWall, preview, fmtCompact } from '../data/format'
import { useStore, useActions, useStoreApi } from '../state/session'
import { quickSegments } from '../data/derive'
import { sourceOf, useSourceQuery } from '../data/source'
import { StatementDetail } from './StatementDetail'
import { ResizeHandle } from '../components/ResizeHandle'
import { usePersisted } from '../state/persist'
import { scopeKey, useScope, useScopedStatements, useResponseBase } from '../data/scopedstmts'
import { useScopedFindings } from '../data/scopedfindings'
import { responseShare, responseUs, shareNote } from '../data/response'
import type { CSSProperties } from 'react'
import { enterFrom } from '../components/motion'
import { filterStatements, rankStatements, stmtSorts } from '../data/stmtsearch'
import type { StmtSortKey, Store } from '../state/store'
import { pinnedFirst, markCss } from '../data/marks'
import { StmtMarkControls, useDocMarks, PinIcon } from '../components/StmtMark'
import { stmtRef } from '../data/annotations'
import { ObjectMatrix } from './ObjectMatrix'

const ROW_H = 76

type StmtPane = 'statements' | 'objects'

/** `State.stmtAsk` as of the last time a tab showed the object map: a larger count since means a statement was asked for. */
const askSeen = new WeakMap<Store, number>()

/**
 * The Statements view: the statement list with the selected statement, or (the `Statements | Objects` segment over the list, kept in
 * localStorage) the object map (views/ObjectMatrix.tsx). A request to show a statement (a sql_id link, a jump from another view, the object
 * map's own "Row flow" links: `State.stmtAsk`) brings the list back, so no link lands on the map.
 */
export function Statements({ doc, consoleLayout: layout }: { doc: TraceDoc; consoleLayout?: boolean }) {
  const consoleLayout = useConsoleLayout(layout)
  const store = useStoreApi()
  const ask = useStore((s) => s.stmtAsk)
  const [stored, setPane] = usePersisted<StmtPane>('mtkprof.stmt.pane', 'statements')
  const asked = stored === 'objects' && ask > (askSeen.get(store) ?? 0)
  const pane: StmtPane = stored === 'objects' && !asked ? 'objects' : 'statements'
  useEffect(() => { if (asked) setPane('statements'); else if (pane === 'objects') askSeen.set(store, ask) }, [asked, pane, ask, store]) // eslint-disable-line react-hooks/exhaustive-deps
  const switcher = (
    <span className="seg wb-pane" role="group" aria-label="Statements view">
      <button aria-pressed={pane === 'statements'} onClick={() => setPane('statements')} title="the statements, ranked, with the selected one's detail">Statements</button>
      <button aria-pressed={pane === 'objects'} onClick={() => { askSeen.set(store, ask); setPane('objects') }} title="the object map: the tables, indexes and sequences the plans touch, how each is reached and which are joined">Objects</button>
    </span>
  )
  return pane === 'objects' ? <ObjectMatrix doc={doc} consoleLayout={consoleLayout} switcher={switcher} /> : <StatementList doc={doc} consoleLayout={consoleLayout} switcher={switcher} />
}

/**
 * Two panes: the ranked statement list and the selected statement (its context is a section of the detail).
 * `consoleLayout` (the desktop's console) marks the root `wb-console` and lays the detail out as panels; the list and its keys are the same.
 */
function StatementList({ doc, consoleLayout, switcher }: { doc: TraceDoc; consoleLayout: boolean; switcher: ReactNode }) {
  const actions = useActions()
  const sel = useStore((s) => s.selection.stmt)
  const inclusive = useStore((s) => s.inclusive)
  // the list's controls live in the tab's session store, so they survive a tab switch or a visit to another view
  const { q, hideSys, sort: sortKey } = useStore((s) => s.stmtList)
  const [listW, setListW] = usePersisted<number | null>('mtkprof.listW', null)
  const source = sourceOf(doc)
  const scope = useScope(doc)
  const roles = useSourceQuery(source, `roles:${scopeKey(scope)}`, (signal) => source.stmtRoles(scope, signal), 'roles').data
  const sort = stmtSorts.find((s) => s.id === sortKey)!
  const ss = useScopedStatements(doc)
  const { stats, narrowed } = ss
  const totalUs = useResponseBase(doc, scope, narrowed) // percentages are of the scope's response time only when the numbers are the scope's
  // the ranking depends on the sort and the mode only, the filter on the (deferred) text: a keystroke filters a ranked list and keeps typing responsive
  const ranked = useMemo(() => rankStatements(stats, sortKey, inclusive), [stats, sortKey, inclusive])
  const dq = useDeferredValue(q)
  // pinned statements first (each group in the ranking's order); a pin orders, it does not filter: the text, no SYS and the scope hide a pinned statement too
  const marks = useDocMarks(doc)
  const passed = useMemo(() => filterStatements(doc, ranked, { narrowed, byEvent: !!scope.events, hideSys, q: dq }), [doc, ranked, narrowed, scope.events, hideSys, dq])
  const rows = useMemo(() => pinnedFirst(passed, (r) => marks.pinned.has(r.id)), [passed, marks])
  const nPinned = useMemo(() => rows.reduce((n, r) => n + (marks.pinned.has(r.id) ? 1 : 0), 0), [rows, marks])
  const pinnedHidden = marks.pinned.size - nPinned
  const filtering = dq !== q // the text is ahead of the list
  const maxResp = rows.reduce((a, s) => Math.max(a, responseUs(s)), 0)
  const scopedFindings = useScopedFindings(doc).findings
  const findingsOf = useMemo(() => { const m = new Map<number, number>(); for (const f of scopedFindings) if (f.statement >= 0) m.set(f.statement, (m.get(f.statement) ?? 0) + 1); return m }, [scopedFindings])

  useEffect(() => { if (!ss.pending && (sel === null || !stats[sel]) && rows.length) actions.pickStmt(rows[0].id) }, [rows, sel, stats, ss.pending]) // (not a row of the whole trace while the scope's list is on its way)

  const scrollRef = useRef<HTMLDivElement>(null)
  // another statement in the detail pane: it slides in from the side of the list it came from (j: from below) and cross-blurs
  const detailRef = useRef<HTMLElement>(null)
  const lastSel = useRef(sel)
  useLayoutEffect(() => {
    const last = lastSel.current
    lastSel.current = sel
    if (last === null || sel === null || last === sel) return
    const i = rows.findIndex((r) => r.id === sel)
    const j = rows.findIndex((r) => r.id === last)
    enterFrom(detailRef.current, i >= 0 && j >= 0 ? i - j : 0)
  }, [sel]) // eslint-disable-line react-hooks/exhaustive-deps -- `rows` as of the pick
  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => ROW_H, overscan: 10 })
  const move = (d: number) => {
    const i = rows.findIndex((r) => r.id === sel)
    const j = Math.min(rows.length - 1, Math.max(0, i + d))
    if (rows[j]) { actions.pickStmt(rows[j].id); virt.scrollToIndex(j) }
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable) return
      if (e.key === 'j' || e.key === 'ArrowDown') { move(1); e.preventDefault() }
      if (e.key === 'k' || e.key === 'ArrowUp') { move(-1); e.preventDefault() }
      // p pins (unpins) the selected statement, c gives it the next colour (Shift+C the previous; past the last: none)
      if ((e.key === 'p' || e.key === 'c' || e.key === 'C') && !e.metaKey && !e.ctrlKey && !e.altKey && sel !== null && doc.statements[sel]) {
        const ref = marks.byId.get(sel)?.stmt ?? stmtRef(doc.statements[sel])
        if (e.key === 'p') actions.pinStmt(ref); else actions.cycleStmtColor(ref, e.key === 'C' ? -1 : 1)
        e.preventDefault()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  return (
    <div className={'wb' + (consoleLayout ? ' wb-console' : '')} style={listW ? ({ '--list-w': `${listW}px` } as CSSProperties) : undefined}>
      <aside className="wb-list" aria-label="Statements">
        <div className="wb-head">
          <div className="t">{switcher}<span className="dim">{narrowed ? rows.length : rows.length === doc.statements.length ? rows.length : `${rows.length} of ${doc.statements.length}`}</span></div>
          {narrowed && <p className="xs dim" title="window, selected files and session contexts">{rows.length} of {ss.total} statements in scope{ss.loading ? ' …' : ''}</p>}
          {pinnedHidden > 0 && <p className="xs dim mk-hidden" title="a pin keeps a statement at the top of the list; the filter text, no SYS and the scope (window, files, sessions) still hide it"><PinIcon /> {pinnedHidden} pinned {pinnedHidden === 1 ? 'statement is' : 'statements are'} not listed (filter or scope)</p>}
          {ss.notice && <p className="xs callout">{ss.notice}</p>}
          <input type="search" placeholder="filter by sql_id or text" aria-label="Filter statements" value={q} onChange={(e) => actions.setStmtList({ q: e.target.value })} />
          <div className="opts">
            <label>by <select value={sortKey} onChange={(e) => actions.setStmtList({ sort: e.target.value as StmtSortKey })}>{stmtSorts.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</select></label>
            <span className="seg" role="group" aria-label="Statistics mode">
              <button aria-pressed={!inclusive} onClick={() => actions.setInclusive(false)} title="exclude recursive children, like tkprof">self</button>
              <button aria-pressed={inclusive} onClick={() => actions.setInclusive(true)} title="include recursive children">inclusive</button>
            </span>
            <button className={'quiet' + (hideSys ? ' on' : '')} aria-pressed={hideSys} onClick={() => actions.setStmtList({ hideSys: !hideSys })} title="hide recursive statements parsed by SYS">no SYS</button>
          </div>
        </div>
        <div className="wb-scroll" ref={scrollRef} aria-busy={filtering} style={filtering ? { opacity: 0.6 } : undefined}>
          <div style={{ height: virt.getTotalSize(), position: 'relative' }}>
            {virt.getVirtualItems().map((vi) => {
              const st = rows[vi.index]
              const s = doc.statements[st.id]
              const resp = responseUs(st)
              const segs = quickSegments(doc, st, roles).filter((x) => x.us > 0)
              const segTotal = Math.max(resp, segs.reduce((a, x) => a + x.us, 0))
              const nf = findingsOf.get(st.id) ?? 0
              const mk = marks.byId.get(st.id)
              const pin = !!mk?.pinned
              return (
                <div key={st.id} className={'item' + (sel === st.id ? ' on' : '') + (mk?.color ? ' marked' : '') + (pin ? ' pinned' : '') + (pin && vi.index === nPinned - 1 && nPinned < rows.length ? ' pin-last' : '')}
                  style={{ position: 'absolute', top: vi.start, height: ROW_H, left: 0, right: 0, ...(mk?.color ? { '--mk': markCss(mk.color) } : null) } as CSSProperties}
                  onClick={() => actions.pickStmt(st.id)} role="button" tabIndex={-1}>
                  <div className="txt mono" title={preview(s.text, 300)}>{preview(s.text, 120)}</div>
                  <StmtMarkControls doc={doc} id={st.id} keys quiet className="item-mk" />
                  <div className="bar" style={{ width: `${(100 * resp) / (maxResp || 1)}%` }}>{segs.map((x) => <i key={x.role} style={{ width: `${(100 * x.us) / segTotal}%`, background: `var(--c-${x.role})` }} />)}</div>
                  <div className="n">{sortKey === 'first' ? firstCall(doc, st) : sortKey === 'resp' || sortKey === 'self' || sortKey === 'cpu' || sortKey === 'waits' || sortKey === 'idle' ? fmtDur(sort.of(st, inclusive)) : fmtCompact(sort.of(st, inclusive))}<small title={sortKey === 'resp' ? shareNote(responseShare(st, totalUs)) : undefined}>{sortKey === 'resp' ? fmtPct(resp, totalUs, 0) : fmtDur(resp)}</small></div>
                  <div className="id">
                    <StmtLink doc={doc} id={st.id} direct />
                    <OptMark sqlId={s.sqlId} />
                    <DumpMark by={{ sqlId: s.sqlId }} />
                    <span>{fmtInt(st.executions)} exec{st.executions === 1 ? '' : 's'}</span>
                    {st.allCalls.rows > 0 && <span>{fmtCompact(st.allCalls.rows)} row{st.allCalls.rows === 1 ? '' : 's'}</span>}
                    {st.minDepth > 0 && <span>depth {st.minDepth}</span>}
                    {st.errors > 0 && <span className="err">{st.errors} error{st.errors === 1 ? '' : 's'}</span>}
                    {nf > 0 && <span className="fl" title={`${nf} finding${nf === 1 ? '' : 's'}`}>ⓘ {nf}</span>}
                  </div>
                </div>
              )
            })}
          </div>
          {rows.length === 0 && <p className="muted small" style={{ padding: '1rem' }}>No match.</p>}
        </div>
      </aside>
      <section className="wb-detail" ref={detailRef}>
        {sel !== null && doc.statements[sel] ? <StatementDetail doc={doc} id={sel} stats={stats[sel]} narrowed={narrowed} consoleLayout={consoleLayout} /> : <p className="muted">No statement selected.</p>}
      </section>
      <ResizeHandle anchor="start" className="resizer-list" label="Resize statement list" min={240} maxFrac={0.4} onChange={setListW} />
    </div>
  )
}

/** When a statement was first called: wall clock, or the offset into the trace when there is none. */
function firstCall(doc: TraceDoc, st: StmtStats): string {
  if (st.firstTim <= 0) return '–'
  return st.firstWallUs ? fmtWall(st.firstWallUs, doc.tzOffsetMin) : `+${fmtDur(st.firstTim - doc.span.firstTim)}`
}
