import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { ctxKey } from '../data/fileset'
import { TimelineChart } from './TimelineChart'
import type { TraceDoc } from '../data/doc'
import { StmtLink, LinkText } from '../components/StmtLink'
import { fmtDur, fmtInt, fmtCompact, fmtPct, preview } from '../data/format'
import { scopeOf, type Scope } from '../state/store'
import { useStore, useActions } from '../state/session'
import { sourceOf, useSourceQuery } from '../data/source'
import { componentRowsFrom, quickSegments, type ComponentRow, type ScopeProfile, type StmtWait } from '../data/derive'
import { fitTicks, ticks, tickLabel, tickUnit, zoomedAxis } from '../data/scale'
import { useAxisFit } from '../components/useAxisFit'
import { labelInk } from '../components/colors'
import { useThemeTick } from '../components/useThemeTick'
import { Findings, findingText } from './Findings'
import { Lanes, LABEL_W, type LaneColor } from './Lanes'
import { Minimap } from '../components/Minimap'
import { MenuItem, ToolbarMenu } from '../components/ToolbarMenu'
import { WindowBar } from '../components/WindowBar'
import { ExperienceStrip } from './Experiences'
import { NONE, type StmtStats } from '../data/types'
import { scopeKey, useAxis, useScope, useScopedStatements, type ScopedStatements } from '../data/scopedstmts'
import { useScopedFindings } from '../data/scopedfindings'
import { PopText, Shimmer, SoftText } from '../components/motion'
import { selectedCount, fileCount } from '../data/fileset'
import { barParts, concentrationLede, responseOf, responseShare, responseUs, sessionsLabel, shareNote } from '../data/response'
import { useOptLinks } from '../shell/optlinks'
import { someOf, traceInfo, whenOf } from '../data/traceinfo'
import { ledgerOrder, shadeCss, shadeRanks } from '../data/eventshades'

const TOP_STATEMENTS = 8
const LEDGER_ROWS = 5

export function Overview({ doc }: { doc: TraceDoc }) {
  const actions = useActions()
  const state = useStore((s) => s)
  const source = sourceOf(doc)
  const scope = scopeOf(state)
  const profile = useSourceQuery(source, `profile:${scope.window ? `${scope.window.startTim}:${scope.window.endTim}` : ''}|${ctxKey(scope.contexts)}|${scope.includeIdle ? 1 : 0}`,
    (signal) => source.profile(scope, signal))
  // the base of every percentage here: Σ session spans of the scope (response.ts), with the wall clock beside it
  const resp = useMemo(() => responseOf(doc, scope, profile.data), [doc, scope, profile.data])
  const totalUs = resp.responseUs
  const sessions = sessionsLabel(resp, fmtDur)
  const rows = useMemo(() => componentRowsFrom(doc, profile.data ?? null, totalUs), [doc, profile.data, totalUs])
  const ss = useScopedStatements(doc)
  const stmts = useMemo(() => [...ss.stats].filter((s) => s.allCalls.count > 0).sort((a, b) => responseUs(b) - responseUs(a)), [ss.stats])
  const lede = ss.pending || ss.loading || profile.loading || profile.error || (ss.notice !== null) ? '' : concentrationLede(totalUs, stmts, !!scope.window)
  const [timeView, setTimeView] = useState<'lanes' | 'event' | 'class'>('lanes')
  const [laneColor, setLaneColor] = useState<LaneColor>('phase')
  const [laneWaits, setLaneWaits] = useState(false)
  const [showOpen, setShowOpen] = useState(false)
  // the shade of each wait event (eventshades.ts), ranked over the scope without the window: the bar, its ledger, the lanes'
  // wait strip and the by-event chart draw an event alike, and a window never recolours one
  const baseQ = useSourceQuery(source, scope.window ? `profile:|${ctxKey(scope.contexts)}|${scope.includeIdle ? 1 : 0}` : 'profile:-',
    (signal) => (scope.window ? source.profile({ ...scope, window: null }, signal) : null), 'shades')
  const lastBase = useRef<ScopeProfile | null>(null) // the scope's profile before the window, until the query above answers
  if (!scope.window && profile.data) lastBase.current = profile.data
  const baseProfile = scope.window ? baseQ.data ?? lastBase.current ?? profile.data ?? null : profile.data ?? null
  const ranks = useMemo(() => shadeRanks(componentRowsFrom(doc, baseProfile, 0).filter((r) => r.kind === 'wait')), [doc, baseProfile])
  // the same ranks keep the same map: the chart under a dragged slider is not set again
  const ranksKey = [...ranks].join(';')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shades = useMemo(() => ranks, [ranksKey])
  // the chart's legend in the order of the ledger above it
  const order = useMemo(() => (timeView === 'lanes' ? undefined : ledgerOrder(rows, timeView)), [rows, timeView])
  // the whole-trace strip shows the lanes' zoomed range (or the selected files' / sessions' one, which it marks itself)
  const axis = useAxis(doc)
  const zoomTop = state.lanesZoom[state.lanesZoom.length - 1]
  const zoom = useMemo(() => zoomedAxis(axis, zoomTop), [axis, zoomTop])
  const hasMinimap = (doc.stats.minimap?.cpu.length ?? 0) > 0
  const profileOk = !(profile.loading && !profile.data) && !(profile.error || (!profile.data && (scope.window || scope.contexts)))
  return (
    // one grid for the page: a label gutter as wide as the lanes' labels, then the plot column, where every bar and lane of
    // the Overview starts and ends (the masthead's facts, the response-time bar, the whole-trace strip, the lanes, the chart, the statements' bars)
    <div className="ov" style={{ '--ov-gutter': `${LABEL_W}px` } as CSSProperties}>
      <section className="hero">
        <Masthead doc={doc} scope={scope} totalUs={totalUs} notes={[sessions, state.window ? 'window' : '', state.files ? `${selectedCount(doc, state.files)} of ${fileCount(doc)} files` : '']} />
        {lede && <p className="lede">{lede}</p>}
        <div className={'ov-fig ov-resp' + (profileOk ? ' with-axis' : '')}>
          <div className="ov-gut"><span className="ov-gl">Response time</span><span className="ov-gs">by event, largest first</span></div>
          {/* a newer snapshot of the same scope (live follow) keeps the last profile until its own arrives: the values swap in place */}
          {profile.loading && !profile.data ? <p className="muted small"><Shimmer>Loading selection profile…</Shimmer></p>
            : !profileOk ? <p className="muted small">Profile of the selection unavailable.</p>
            : <><Axis totalUs={totalUs} /><Track rows={rows} totalUs={totalUs} shades={shades} /><Ledger rows={rows} totalUs={totalUs} shades={shades} /></>}
        </div>
      </section>

      <section className="section ov-time">
        <header><h2>Timeline</h2>
          <span className="hint">{timeView === 'lanes' ? 'lane per statement, by first call · drag: set window · click a block: window it · double-click: open · Esc: clear' : 'busy time per bucket · slider: set window · Esc: clear'}</span>
          <span className="tools">
            <ToolbarMenu label="Show" badge={laneWaits ? 'waits' : undefined} disabled={timeView !== 'lanes'} title={timeView === 'lanes' ? 'how the lanes are coloured, and the wait strips under them' : 'the lane options apply to the lanes view'} className="tbmenu-sm" open={showOpen} onOpenChange={setShowOpen}>
              <div className="tb-items">
                <MenuItem on={laneColor === 'phase'} onClick={() => setLaneColor('phase')} title="PARSE / EXEC / FETCH / CLOSE / other">Colour by phase</MenuItem>
                <MenuItem on={laneColor === 'resource'} onClick={() => setLaneColor('resource')} title="the statement's dominant resource">Colour by resource</MenuItem>
                <div className="tb-sep" role="separator" />
                <MenuItem on={laneWaits} onClick={() => setLaneWaits((v) => !v)} title="a strip of the wait events under each lane">Wait strips</MenuItem>
              </div>
            </ToolbarMenu>
            <span className="seg" role="group" aria-label="Time view">
            <button aria-pressed={timeView === 'lanes'} onClick={() => setTimeView('lanes')}>lanes</button>
            <button aria-pressed={timeView === 'event'} onClick={() => setTimeView('event')} title="top 10 events, rest folded">by event</button>
            <button aria-pressed={timeView === 'class'} onClick={() => setTimeView('class')} title="by wait class">by class</button>
          </span></span></header>
        <WindowBar doc={doc} zoom={timeView === 'lanes'} />
        {hasMinimap && (
          <div className="ov-fig ov-mini">
            <div className="ov-gut"><span className="ov-gs">whole trace</span></div>
            <Minimap doc={doc} detail={timeView === 'lanes' && zoom ? { startTim: zoom.base, endTim: zoom.base + zoom.span } : null} />
          </div>
        )}
        {timeView === 'lanes' && <ExperienceStrip doc={doc} axis={zoom ?? axis} gutter />}
        {timeView === 'lanes' ? <Lanes doc={doc} colorBy={laneColor} showWaits={laneWaits} shades={shades} /> : <TimelineChart doc={doc} by={timeView} shades={shades} order={order} gutter={LABEL_W} />}
      </section>

      <section className="section">
        <header><h2>Statements</h2><span className="hint">incl. recursive children and idle between calls · statement totals can overlap{ss.narrowed ? ` · ${ss.inScope} of ${ss.total} statements in scope` : ''}</span>
          <span className="tools"><button className="link" onClick={() => actions.setView('statements')}>all {stmts.length} statements</button></span></header>
        {ss.notice && <p className="callout">{ss.notice}</p>}
        {ss.narrowed && scope.window && <p className="small muted">Calls overlapping the window count whole; percentages use the response time inside the window and can exceed 100%.</p>}
        {ss.pending || ss.loading || profile.loading ? <p className="muted small"><Shimmer>Loading selection statistics…</Shimmer></p> : <StatementLedger doc={doc} stmts={stmts} totalUs={ss.notice ? responseOf(doc, { window: null, contexts: null }).responseUs : totalUs} />}
      </section>

      <Findings doc={doc} />

      <TraceFacts doc={doc} ss={ss} scope={scope} profile={profile.data ?? null} />
    </div>
  )
}

const TIME_NOTE = 'from the start of the first call to the end of the last call or wait, idle time between calls included; '
  + 'several sessions: the sum of their spans (wall: the clock time they cover)'

/**
 * The head of the Overview: the time in the trace (the base of every percentage below), then when, on which database and in
 * which session and module it ran (`traceinfo.ts`). All of it follows the scope: the window's clock, the selected files'
 * instances, the sessions and modules of the contexts in scope.
 */
function Masthead({ doc, scope, totalUs, notes }: { doc: TraceDoc; scope: Scope; totalUs: number; notes: string[] }) {
  const info = useMemo(() => traceInfo(doc, scope), [doc, scope])
  const when = whenOf(info)
  const note = notes.filter(Boolean).join(' · ')
  const product = ['Oracle', info.product, info.version].filter(Boolean).join(' ')
  const where = [info.instances.length > 1 ? `instances ${someOf(info.instances)}` : info.instances[0] && `instance ${info.instances[0]}`, info.host && `on ${info.host}`].filter(Boolean).join(' ')
  const one = (xs: string[], many: string) => (xs.length === 1 ? xs[0] : `${xs.length} ${many}`)
  const client = [someOf(info.drivers), info.services.length > 0 && `service ${someOf(info.services)}`].filter(Boolean).join(' · ')
  const facts = [!!when, !!(info.db || info.version), info.sessions.length > 0 || !!client, info.modules.length > 0].filter(Boolean).length
  return (
    // on the page grid (.ov): the time in the label gutter, the facts in four equal columns over the plot column (two below 72rem)
    <div className="masthead" data-facts={facts}>
      <div className="mh-cell mh-time" title={TIME_NOTE}>
        <h1><span className="mh-l">Time in trace</span><span className="mh-v"><PopText text={fmtDur(totalUs)} /></span></h1>
        {note && <span className="mh-s">{note}</span>}
      </div>
      {when && (
        <div className="mh-cell" title={scope.window ? 'wall clock of the time window' : 'wall clock of the trace, in its own time zone'}>
          <span className="mh-l">{scope.window ? 'Window' : 'When'}</span>
          <span className="mh-v">{when.time}</span>
          <span className="mh-s">{when.date}</span>
        </div>
      )}
      {(info.db || info.version) && (
        <div className="mh-cell" title={[info.platform && `${info.host || 'host'}: ${info.platform}`, info.pdbs.length > 1 && `PDBs ${someOf(info.pdbs, 20)}`].filter(Boolean).join('\n')}>
          <span className="mh-l">Database</span>
          <span className="mh-v">{[info.db, info.pdbs.length > 1 ? `${info.pdbs.length} PDBs` : info.pdbs[0]].filter(Boolean).join(' · ') || '–'}</span>
          <span className="mh-s">{product}</span>
          {where && <span className="mh-s">{where}</span>}
          {info.role && <span className="mh-s mh-warn">{info.role}</span>}
        </div>
      )}
      {(info.sessions.length > 0 || client) && (
        <div className="mh-cell" title={[info.sessions.length > 1 && `sessions ${someOf(info.sessions, 20)}`, info.clientIds.length > 0 && `client id ${someOf(info.clientIds, 20)}`].filter(Boolean).join('\n')}>
          <span className="mh-l">Session</span>
          <span className="mh-v">{info.sessions.length ? one(info.sessions, 'sessions') : '–'}</span>
          {info.sessions.length > 1 && <span className="mh-s">{someOf(info.sessions)}</span>}
          {client && <span className="mh-s">{client}</span>}
          {info.pxSlaves > 0 && <span className="mh-s">+ {info.pxSlaves} PX slave{info.pxSlaves === 1 ? '' : 's'}</span>}
          {info.clientIds.length > 0 && info.sessions.length <= 1 && <span className="mh-s">client id {someOf(info.clientIds, 1)}</span>}
        </div>
      )}
      {info.modules.length > 0 && (
        <div className="mh-cell" title={[`modules ${someOf(info.modules, 20)}`, info.actions.length > 0 && `actions ${someOf(info.actions, 20)}`].filter(Boolean).join('\n')}>
          <span className="mh-l">Module</span>
          <span className="mh-v">{one(info.modules, 'modules')}</span>
          {info.modules.length > 1 && <span className="mh-s">{someOf(info.modules)}</span>}
          {info.actions.length > 0 && <span className="mh-s">{info.actions.length === 1 ? `action ${info.actions[0]}` : `${info.actions.length} actions: ${someOf(info.actions)}`}</span>}
        </div>
      )}
    </div>
  )
}

function Axis({ totalUs }: { totalUs: number }) {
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
const rowColor = (r: ComponentRow, shades: Map<number, number>) => (r.kind === 'wait' ? shadeCss(r.role, shades.get(r.event) ?? 0) : `var(--c-${r.role})`)

/** The response-time bar: one segment per component, on the axis above it. */
function Track({ rows, totalUs, shades }: { rows: ComponentRow[]; totalUs: number; shades: Map<number, number> }) {
  const actions = useActions()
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
        return (
          <div key={r.label} className={'seg' + (fits && labelInk(fill) === 'dark' ? ' ink-dark' : '')} style={{ width: `${(100 * r.us) / scale}%`, background: fill, cursor: r.event !== NONE ? 'pointer' : undefined }}
            title={`${r.label}: ${fmtDur(r.us)} (${fmtPct(r.us, totalUs)})${r.count ? `, ${fmtInt(r.count)} waits` : ''}`}
            onClick={r.event !== NONE ? () => actions.selectEvent(r.event) : undefined}>
            {fits ? r.label : ''}
          </div>
        )
      })}
      {rest > 0 && <div className="seg rest" style={{ width: `${(100 * rest) / scale}%` }} title={`other: ${fmtDur(rest)}`} />}
    </div>
  )
}

function Ledger({ rows, totalUs, shades }: { rows: ComponentRow[]; totalUs: number; shades: Map<number, number> }) {
  const actions = useActions()
  const main = rows.filter((r) => r.kind !== 'unaccounted' && r.us > 0)
  const top = main.slice(0, LEDGER_ROWS)
  const rest = main.slice(LEDGER_ROWS)
  const restUs = rest.reduce((a, r) => a + r.us, 0)
  const un = rows.find((r) => r.kind === 'unaccounted')
  const note = (r: ComponentRow) => {
    if (r.kind === 'cpu' || !r.count) return ''
    if (r.role === 'idle') return `${fmtInt(r.count)} ${/message from client/.test(r.label) ? 'round trips' : 'waits'}`
    return `${fmtInt(r.count)} wait${r.count === 1 ? '' : 's'}, ${r.count <= 10 ? `longest ${fmtDur(r.maxUs)}` : `avg ${fmtDur(r.us / r.count)}`}`
  }
  return (
    <dl className="ledger">
      {top.map((r) => (
        <div key={r.label} className={r.event !== NONE ? 'row-click' : undefined} onClick={r.event !== NONE ? () => actions.selectEvent(r.event) : undefined}>
          <dt><i className="swatch" style={{ background: rowColor(r, shades) }} />{r.label}</dt>
          <dd><span><SoftText text={fmtDur(r.us)} align="end" /></span><span><SoftText text={fmtPct(r.us, totalUs)} align="end" /></span><span className="n"><SoftText text={note(r)} /></span></dd>
        </div>
      ))}
      {(rest.length > 0 || un) && (
        <div className="rest">
          <dt className="dim">{rest.length > 0 ? `${rest.length} more` : ''}{rest.length > 0 && un ? ' · ' : ''}{un ? `unaccounted ${un.us < 0 ? '−' : ''}${fmtDur(Math.abs(un.us))}` : ''}</dt>
          <dd><span className="dim">{rest.length > 0 ? fmtDur(restUs) : ''}</span><span className="dim">{rest.length > 0 ? fmtPct(restUs, totalUs) : ''}</span><span className="n"><button className="link" onClick={() => actions.setView('waits')}>all waits</button></span></dd>
        </div>
      )}
    </dl>
  )
}

/** Top statements, each with its own profile bar drawn on the shared time axis. */
function StatementLedger({ doc, stmts, totalUs }: { doc: TraceDoc; stmts: StmtStats[]; totalUs: number }) {
  const actions = useActions()
  const source = sourceOf(doc)
  const top = stmts.slice(0, TOP_STATEMENTS)
  const scope = useScope(doc)
  const roles = useSourceQuery(source, `roles:${scopeKey(scope)}`, (signal) => source.stmtRoles(scope, signal), 'roles').data
  const topIds = top.map((s) => s.id)
  const waits = useSourceQuery(source, `waits:${topIds.join(',')}:${scopeKey(scope)}`, (signal) => (source.ready ? source.stmtWaits(topIds, 3, scope, signal) : null)).data
  const rest = stmts.slice(TOP_STATEMENTS)
  const restUs = rest.reduce((a, s) => a + responseUs(s), 0)
  const findings = useScopedFindings(doc).findings
  return (
    <div className="stmt-ledger">
      {top.map((st) => {
        const s = doc.statements[st.id]
        const resp = responseUs(st)
        const bar = barParts(quickSegments(doc, st, roles).filter((x) => x.us > 0), totalUs, resp)
        const own = findings.filter((f) => f.statement === st.id)
        return (
          <div key={st.id} className="srow row-click" onClick={() => actions.selectStmt(st.id)}>
            <span className="id"><StmtLink doc={doc} id={st.id} /></span>
            <div className="meta">
              <span className="txt mono">{preview(s.text, 300)}</span>
              <span className="t">{fmtDur(resp)}</span>
              <span className="p" title={shareNote(responseShare(st, totalUs))}>{fmtPct(resp, totalUs)}</span>
            </div>
            {/* over 100 % (a window) the bar is cut at the column's end, its parts in proportion, with a break before the end */}
            <div className={'bar' + (bar.over ? ' over' : '')} title={bar.over ? `${fmtPct(resp, totalUs)} of the response time: the bar is cut at the end of the axis` : undefined}>
              {bar.parts.map((x) => <i key={x.role} style={{ width: `${x.pct}%`, background: `var(--c-${x.role})` }} title={`${x.label} ${fmtDur(x.us)}`} />)}
            </div>
            <div className="note">
              <Note doc={doc} st={st} waits={waits?.get(st.id)} />
              {own.map((f, i) => <span key={i} className="fnote"><span className={`badge ${f.severity}`}>{f.severity}</span><b>{f.title}</b> <LinkText doc={doc} text={findingText(doc, f)} /></span>)}
            </div>
          </div>
        )
      })}
      {rest.length > 0 && <div className="srest">{rest.length} more statement{rest.length === 1 ? '' : 's'} · {fmtDur(restUs)} ({fmtPct(restUs, totalUs)}) <button className="link" onClick={() => actions.setView('statements')}>all</button></div>}
    </div>
  )
}

/** One line per statement: top wait, volume, plan, recursive work. */
function Note({ doc, st, waits }: { doc: TraceDoc; st: StmtStats; waits?: StmtWait[] }) {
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

/**
 * The facts of the trace; with a scope (window, sessions, files) the counts that the scope can answer are the scope's:
 * the statement table's sums, the waits of the profile, the errors, commits and lines of its contexts and files. The rest
 * (unrecognised lines, notes) stays whole-trace.
 */
function TraceFacts({ doc, ss, scope, profile }: { doc: TraceDoc; ss: ScopedStatements; scope: Scope; profile: ScopeProfile | null }) {
  const links = useOptLinks()
  const stats = doc.stats
  const narrows = ss.narrowed
  const rowsOf = ss.stats
  const nExec = rowsOf.reduce((a, s) => a + s.executions, 0)
  const rows = rowsOf.reduce((a, s) => a + s.allCalls.rows, 0)
  const disk = rowsOf.reduce((a, s) => a + s.allCalls.disk, 0)
  const query = rowsOf.reduce((a, s) => a + s.allCalls.query, 0)
  const calls = narrows ? rowsOf.reduce((a, s) => a + s.allCalls.count, 0) : doc.hasFacts ? doc.calls.n : rowsOf.reduce((a, s) => a + s.allCalls.count, 0)
  const waits = narrows && profile ? profile.events.reduce((a, e) => a + e.count, 0) : doc.hasFacts ? doc.waits.n : stats.events.reduce((a, e) => a + e.count, 0)
  const errors = narrows ? rowsOf.reduce((a, s) => a + s.errors, 0) : doc.errors.length
  const txs = narrows ? doc.transactions.filter((t) => (!scope.contexts || scope.contexts.has(t.context)) && (!scope.window || (t.tim >= scope.window.startTim && t.tim <= scope.window.endTim))) : doc.transactions
  const commits = txs.filter((t) => !t.rollback).length, rollbacks = txs.length - commits
  const lines = scope.files ? (doc.file.files ?? []).reduce((a, f, i) => a + (scope.files!.has(i) ? f.lines : 0), 0) : doc.diag.lines
  const facts: string[] = []
  facts.push(`${fmtInt(errors)} error${errors === 1 ? '' : 's'}`)
  facts.push(`${fmtInt(commits)} commit${commits === 1 ? '' : 's'}${rollbacks ? `, ${fmtInt(rollbacks)} rollback${rollbacks === 1 ? '' : 's'}` : ''}`)
  facts.push(`${fmtInt(lines)} lines${doc.diag.unknownLines ? `, ${fmtInt(doc.diag.unknownLines)} unrecognised (first: line ${fmtInt(doc.unknown[0]?.line ?? 0)})` : ''}`)
  if (doc.diag.assumedCursors) facts.push(`${doc.diag.assumedCursors} cursor${doc.diag.assumedCursors === 1 ? '' : 's'} opened before trace start (attributed as tkprof)`)
  if (doc.file.truncated) facts.push('cut by max_dump_file_size')
  facts.push(...(doc.diag.notes ?? []))
  const acts = (doc.diag.notes ?? []).flatMap((n) => { const a = links.noteAction?.(n); return a ? [a] : [] }) // the desktop: open the 10053 file a note says was left out
  return (
    <section className="section facts-sec">
      <header><h2>Trace</h2>{narrows && <span className="hint">counts of the selection · notes are for the whole set</span>}</header>
      <div className="facts">
        <div className="fact"><span className="v">{fmtInt(narrows ? ss.inScope : doc.statements.length)}</span><span className="l">statements</span></div>
        <div className="fact"><span className="v">{fmtCompact(nExec)}</span><span className="l">executions</span></div>
        <div className="fact"><span className="v">{fmtCompact(calls)}</span><span className="l">db calls</span></div>
        <div className="fact"><span className="v">{fmtCompact(waits)}</span><span className="l">waits</span></div>
        <div className="fact"><span className="v">{fmtCompact(rows)}</span><span className="l">rows</span></div>
        <div className="fact" title="physical block reads (p=)"><span className="v">{fmtCompact(disk)}</span><span className="l">disk reads</span></div>
        <div className="fact" title="buffer gets in consistent mode (cr=)"><span className="v">{fmtCompact(query)}</span><span className="l">consistent gets</span></div>
      </div>
      <p className="small muted">{facts.join(' · ')}</p>
      {acts.length > 0 && <p className="small">{acts.map((a, i) => <button key={i} type="button" className="quiet" title={a.title} onClick={a.run}>{a.label}</button>)}</p>}
    </section>
  )
}
