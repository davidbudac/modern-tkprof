import { useMemo, useRef, useState, type CSSProperties } from 'react'
import { ctxKey } from '../data/fileset'
import { TimelineChart } from './TimelineChart'
import type { TraceDoc } from '../data/doc'
import { StmtLink, LinkText } from '../components/StmtLink'
import { fmtDur, fmtInt, fmtCompact, fmtPct, preview } from '../data/format'
import { scopeOf, type Scope } from '../state/store'
import { useStore, useActions } from '../state/session'
import { sourceOf, useSourceQuery } from '../data/source'
import { componentRowsFrom, quickSegments, type ComponentRow, type ScopeProfile } from '../data/derive'
import { zoomedAxis } from '../data/scale'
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
import { selectedCount, fileCount, setNotes, SET_NOTE_PREFIX } from '../data/fileset'
import { barParts, concentrationLede, responseOf, responseShare, responseUs, sessionsLabel, shareNote } from '../data/response'
import { useOptLinks } from '../shell/optlinks'
import { someOf, traceInfo, whenOf } from '../data/traceinfo'
import { ledgerOrder, shadeRanks } from '../data/eventshades'
import { Axis, Note, Track, rowColor } from './overviewParts'
import { useConsoleLayout } from './consoleLayout'
import { ConsoleSummary, ResponsePanel, TopSqlPanel } from './OverviewConsole'
import { EventActions, type EventHighlight } from './eventHighlight'
import { CloseIcon } from '../components/icons'
import { roleLabel, roleOfClass } from '../components/colors'

const TOP_STATEMENTS = 8
const LEDGER_ROWS = 5

/**
 * The Overview. `consoleLayout` draws the desktop's Expert Console layout (OverviewConsole.tsx); without it the nearest
 * `ConsoleLayoutContext` decides, and without that the page keeps the web UI's layout.
 */
export function Overview({ doc, consoleLayout }: { doc: TraceDoc; consoleLayout?: boolean }) {
  const showConsole = useConsoleLayout(consoleLayout)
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
  // the wait event highlighted on the timeline (a row's highlight button, a click on the bar's segment); page state only
  const [hlEvent, setHlEvent] = useState<number | null>(null)
  const hl = useMemo<EventHighlight>(() => ({ event: hlEvent, toggle: (e) => setHlEvent((c) => (c === e ? null : e)) }), [hlEvent])
  const hlInfo = hlEvent === null ? null : doc.events[hlEvent] ?? null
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
  const timeline = (
    <section className="section ov-time">
      <header><h2>Timeline</h2>
        <span className="hint">{timeView === 'lanes' ? 'lane per statement, by first call · drag: set window · click a block: window it · double-click: open · Esc: clear' : 'busy time per bucket · slider: set window · Esc: clear'}</span>
        <span className="tools">
          {hlInfo && (
            <span className="ev-hl-chip" title={timeView === 'class' ? `the class of ${hlInfo.name} is drawn out` : undefined}>
              <span>highlighted <b>{hlInfo.name}</b>{timeView === 'class' ? ` (its class, ${roleLabel[roleOfClass(hlInfo.class, hlInfo.idle)]})` : ''}</span>
              <button type="button" className="quiet icon-btn" onClick={() => setHlEvent(null)} aria-label="Stop highlighting" title="stop highlighting"><CloseIcon /></button>
            </span>
          )}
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
      {timeView === 'lanes' ? <Lanes doc={doc} colorBy={laneColor} showWaits={laneWaits} shades={shades} hl={hl} /> : <TimelineChart doc={doc} by={timeView} shades={shades} order={order} gutter={LABEL_W} highlight={hlEvent} />}
    </section>
  )
  const notes = [sessions, state.window ? 'window' : '', state.files ? `${selectedCount(doc, state.files)} of ${fileCount(doc)} files` : '']
  const stmtBaseUs = ss.notice ? responseOf(doc, { window: null, contexts: null }).responseUs : totalUs
  if (showConsole) {
    return (
      <div className="ov ov-console" style={{ '--ov-gutter': `${LABEL_W}px` } as CSSProperties}>
        <ConsoleSummary doc={doc} scope={scope} totalUs={totalUs} notes={notes} counts={traceCounts(doc, ss, profile.data ?? null)} />
        <SetCheck doc={doc} />
        {totalUs <= 0 && lede && <p className="lede ovc-lede">{lede}</p>}
        <div className="ovc-grid">
          <ResponsePanel rows={rows} totalUs={totalUs} shades={shades} loading={profile.loading && !profile.data} ok={profileOk} hl={hl} />
          <TopSqlPanel doc={doc} ss={ss} stmts={stmts} totalUs={stmtBaseUs} windowed={!!scope.window} loading={ss.pending || ss.loading || profile.loading} />
        </div>
        {timeline}
        <Findings doc={doc} />
        <TraceFacts doc={doc} ss={ss} scope={scope} profile={profile.data ?? null} />
      </div>
    )
  }
  return (
    // one grid for the page: a label gutter as wide as the lanes' labels, then the plot column, where every bar and lane of
    // the Overview starts and ends (the masthead's facts, the response-time bar, the whole-trace strip, the lanes, the chart, the statements' bars)
    <div className="ov" style={{ '--ov-gutter': `${LABEL_W}px` } as CSSProperties}>
      <section className="hero">
        <Masthead doc={doc} scope={scope} totalUs={totalUs} notes={notes} />
        <SetCheck doc={doc} />
        {lede && <p className="lede">{lede}</p>}
        <div className={'ov-fig ov-resp' + (profileOk ? ' with-axis' : '')}>
          <div className="ov-gut"><span className="ov-gl">Response time</span><span className="ov-gs">by event, largest first</span></div>
          {/* a newer snapshot of the same scope (live follow) keeps the last profile until its own arrives: the values swap in place */}
          {profile.loading && !profile.data ? <p className="muted small"><Shimmer>Loading selection profile…</Shimmer></p>
            : !profileOk ? <p className="muted small">Profile of the selection unavailable.</p>
            : <><Axis totalUs={totalUs} /><Track rows={rows} totalUs={totalUs} shades={shades} hl={hl} /><Ledger rows={rows} totalUs={totalUs} shades={shades} hl={hl} /></>}
        </div>
      </section>

      {timeline}

      <section className="section">
        <header><h2>Statements</h2><span className="hint">incl. recursive children and idle between calls · statement totals can overlap{ss.narrowed ? ` · ${ss.inScope} of ${ss.total} statements in scope` : ''}</span>
          <span className="tools"><button className="link" onClick={() => actions.setView('statements')}>all {stmts.length} statements</button></span></header>
        {ss.notice && <p className="callout">{ss.notice}</p>}
        {ss.narrowed && scope.window && <p className="small muted">Calls overlapping the window count whole; percentages use the response time inside the window and can exceed 100%.</p>}
        {ss.pending || ss.loading || profile.loading ? <p className="muted small"><Shimmer>Loading selection statistics…</Shimmer></p> : <StatementLedger doc={doc} stmts={stmts} totalUs={stmtBaseUs} />}
      </section>

      <Findings doc={doc} />

      <TraceFacts doc={doc} ss={ss} scope={scope} profile={profile.data ?? null} />
    </div>
  )
}

/** What the set mixes, at the head of the page: tim clocks (their tim values do not compare), databases, instances, hosts, versions. */
function SetCheck({ doc }: { doc: TraceDoc }) {
  const notes = setNotes(doc)
  if (notes.length === 0) return null
  return (
    <div className="callout set-check" role="note">
      <ul>{notes.map((n) => <li key={n}>{n.charAt(0).toUpperCase() + n.slice(1)}</li>)}</ul>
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

function Ledger({ rows, totalUs, shades, hl }: { rows: ComponentRow[]; totalUs: number; shades: Map<number, number>; hl: EventHighlight }) {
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
        <div key={r.label} className={r.event !== NONE ? 'ev-row' + (hl.event === r.event ? ' hl' : '') : undefined}>
          <dt><i className="swatch" style={{ background: rowColor(r, shades) }} />{r.label}{r.event !== NONE && <EventActions event={r.event} name={r.label} hl={hl} />}</dt>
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

/** The counts of the trace, or of the scope where the scope can answer them (TraceFacts; the console's summary strip). */
export function traceCounts(doc: TraceDoc, ss: ScopedStatements, profile: ScopeProfile | null) {
  const narrows = ss.narrowed
  const rowsOf = ss.stats
  const sum = (f: (s: StmtStats) => number) => rowsOf.reduce((a, s) => a + f(s), 0)
  return {
    statements: narrows ? ss.inScope : doc.statements.length,
    nExec: sum((s) => s.executions),
    rows: sum((s) => s.allCalls.rows),
    disk: sum((s) => s.allCalls.disk),
    query: sum((s) => s.allCalls.query),
    calls: narrows ? sum((s) => s.allCalls.count) : doc.hasFacts ? doc.calls.n : sum((s) => s.allCalls.count),
    waits: narrows && profile ? profile.events.reduce((a, e) => a + e.count, 0) : doc.hasFacts ? doc.waits.n : doc.stats.events.reduce((a, e) => a + e.count, 0),
  }
}

/**
 * The facts of the trace; with a scope (window, sessions, files) the counts that the scope can answer are the scope's:
 * the statement table's sums, the waits of the profile, the errors, commits and lines of its contexts and files. The rest
 * (unrecognised lines, notes) stays whole-trace.
 */
function TraceFacts({ doc, ss, scope, profile }: { doc: TraceDoc; ss: ScopedStatements; scope: Scope; profile: ScopeProfile | null }) {
  const links = useOptLinks()
  const narrows = ss.narrowed
  const { statements, nExec, rows, disk, query, calls, waits } = traceCounts(doc, ss, profile)
  const errors = narrows ? ss.stats.reduce((a, s) => a + s.errors, 0) : doc.errors.length
  const txs = narrows ? doc.transactions.filter((t) => (!scope.contexts || scope.contexts.has(t.context)) && (!scope.window || (t.tim >= scope.window.startTim && t.tim <= scope.window.endTim))) : doc.transactions
  const commits = txs.filter((t) => !t.rollback).length, rollbacks = txs.length - commits
  const lines = scope.files ? (doc.file.files ?? []).reduce((a, f, i) => a + (scope.files!.has(i) ? f.lines : 0), 0) : doc.diag.lines
  const facts: string[] = []
  facts.push(`${fmtInt(errors)} error${errors === 1 ? '' : 's'}`)
  facts.push(`${fmtInt(commits)} commit${commits === 1 ? '' : 's'}${rollbacks ? `, ${fmtInt(rollbacks)} rollback${rollbacks === 1 ? '' : 's'}` : ''}`)
  facts.push(`${fmtInt(lines)} lines${doc.diag.unknownLines ? `, ${fmtInt(doc.diag.unknownLines)} unrecognised (first: line ${fmtInt(doc.unknown[0]?.line ?? 0)})` : ''}`)
  if (doc.diag.assumedCursors) facts.push(`${doc.diag.assumedCursors} cursor${doc.diag.assumedCursors === 1 ? '' : 's'} opened before trace start (attributed as tkprof)`)
  if (doc.file.truncated) facts.push('cut by max_dump_file_size')
  facts.push(...(doc.diag.notes ?? []).filter((n) => !n.startsWith(SET_NOTE_PREFIX))) // the set check heads the page (SetCheck)
  const acts = (doc.diag.notes ?? []).flatMap((n) => { const a = links.noteAction?.(n); return a ? [a] : [] }) // the desktop: open the 10053 file a note says was left out
  return (
    <section className="section facts-sec">
      <header><h2>Trace</h2>{narrows && <span className="hint">counts of the selection · notes are for the whole set</span>}</header>
      <div className="facts">
        <div className="fact"><span className="v">{fmtInt(statements)}</span><span className="l">statements</span></div>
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
