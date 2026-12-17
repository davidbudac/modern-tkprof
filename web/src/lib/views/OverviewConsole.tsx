import { useMemo, useState, type KeyboardEvent } from 'react'
import type { TraceDoc } from '../data/doc'
import { StmtLink } from '../components/StmtLink'
import { fmtCompact, fmtDur, fmtInt, fmtPct, preview } from '../data/format'
import type { Scope } from '../state/store'
import { useActions } from '../state/session'
import { sourceOf, useSourceQuery } from '../data/source'
import { quickSegments, type ComponentRow } from '../data/derive'
import { NONE, type Severity, type StmtStats } from '../data/types'
import { scopeKey, useScope, type ScopedStatements } from '../data/scopedstmts'
import { useScopedFindings } from '../data/scopedfindings'
import { PopText, Shimmer, SoftText } from '../components/motion'
import { barParts, responseShare, responseUs, shareNote } from '../data/response'
import { someOf, traceInfo, whenOf } from '../data/traceinfo'
import { Axis, Note, Track, rowColor } from './overviewParts'
import { responseLedger, topShare } from './consoleLayout'
import { EventActions, type EventHighlight } from './eventHighlight'

/*
 * The Overview's Expert Console layout (the desktop's): a compact metadata strip, the response ledger and the top SQL side by side,
 * the unaccounted residual on its own line. Overview.tsx computes the data for both layouts; these parts only draw it.
 * Styles: desktop/src/console-overview.css (classes `ovc-*`).
 */

const RESPONSE_ROWS = 6
const TOP_SQL = 8
const COMPACT_SQL = 5
const LEAD_SQL = 3

const TIME_NOTE = 'from the start of the first call to the end of the last call or wait, idle time between calls included; '
  + 'several sessions: the sum of their spans (wall: the clock time they cover)'

/** Enter or Space on a focusable row does what a click does. */
const keyClick = (run: () => void) => (e: KeyboardEvent) => {
  if (e.target !== e.currentTarget) return
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); run() }
}

export interface SummaryCounts { statements: number; calls: number }

/** The console's head: the response time (the base of every percentage) and the trace's metadata in one row of cells. */
export function ConsoleSummary({ doc, scope, totalUs, notes, counts }: { doc: TraceDoc; scope: Scope; totalUs: number; notes: string[]; counts: SummaryCounts }) {
  const info = useMemo(() => traceInfo(doc, scope), [doc, scope])
  const when = whenOf(info)
  const note = notes.filter(Boolean).join(' · ')
  const product = ['Oracle', info.product, info.version].filter(Boolean).join(' ')
  const where = [info.instances.length > 1 ? `instances ${someOf(info.instances)}` : info.instances[0] && `instance ${info.instances[0]}`, info.host && `on ${info.host}`].filter(Boolean).join(' ')
  const one = (xs: string[], many: string) => (xs.length === 1 ? xs[0] : `${xs.length} ${many}`)
  const client = [someOf(info.drivers), info.services.length > 0 && `service ${someOf(info.services)}`].filter(Boolean).join(' · ')
  const db = [info.db, info.pdbs.length > 1 ? `${info.pdbs.length} PDBs` : info.pdbs[0]].filter(Boolean).join(' / ')
  const sessionSub = [info.sessions.length > 1 ? someOf(info.sessions) : '', client, info.pxSlaves > 0 ? `+ ${info.pxSlaves} PX slave${info.pxSlaves === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ')
  return (
    <div className="ovc-summary" role="group" aria-label="Trace summary">
      <div className="ovc-metric ovc-time" title={TIME_NOTE}>
        <h1><span className="ovc-ml">Response time</span><strong><PopText text={fmtDur(totalUs)} /></strong></h1>
        {note && <span className="ovc-ms">{note}</span>}
      </div>
      {when && (
        <div className="ovc-metric" title={scope.window ? 'wall clock of the time window' : 'wall clock of the trace, in its own time zone'}>
          <span className="ovc-ml">{scope.window ? 'Window' : 'When'}</span><strong>{when.time}</strong><span className="ovc-ms">{when.date}</span>
        </div>
      )}
      {(info.db || info.version) && (
        <div className="ovc-metric" title={[product, where, info.platform && `${info.host || 'host'}: ${info.platform}`, info.pdbs.length > 1 && `PDBs ${someOf(info.pdbs, 20)}`, info.role].filter(Boolean).join('\n')}>
          <span className="ovc-ml">Database</span><strong>{db || '–'}</strong>
          <span className={'ovc-ms' + (info.role ? ' ovc-warn' : '')}>{info.role || product}</span>
        </div>
      )}
      {(info.sessions.length > 0 || client) && (
        <div className="ovc-metric" title={[info.sessions.length > 1 && `sessions ${someOf(info.sessions, 20)}`, client, info.clientIds.length > 0 && `client id ${someOf(info.clientIds, 20)}`].filter(Boolean).join('\n')}>
          <span className="ovc-ml">Session</span><strong className="mono">{info.sessions.length ? one(info.sessions, 'sessions') : '–'}</strong>
          {sessionSub && <span className="ovc-ms">{sessionSub}</span>}
        </div>
      )}
      {info.modules.length > 0 && (
        <div className="ovc-metric" title={[`modules ${someOf(info.modules, 20)}`, info.actions.length > 0 && `actions ${someOf(info.actions, 20)}`].filter(Boolean).join('\n')}>
          <span className="ovc-ml">Module</span><strong>{one(info.modules, 'modules')}</strong>
          {info.actions.length > 0 && <span className="ovc-ms">{info.actions.length === 1 ? `action ${info.actions[0]}` : `${info.actions.length} actions`}</span>}
        </div>
      )}
      <div className="ovc-metric"><span className="ovc-ml">Statements</span><strong><SoftText text={fmtInt(counts.statements)} /></strong></div>
      <div className="ovc-metric"><span className="ovc-ml">Calls</span><strong><SoftText text={fmtCompact(counts.calls)} /></strong></div>
    </div>
  )
}

/**
 * The response profile: the bar on its axis, the largest components in a table, the rest folded, the residual apart. A wait
 * event's row has the highlight and Waits actions (`hl`).
 */
export function ResponsePanel({ rows, totalUs, shades, loading, ok, hl }: { rows: ComponentRow[]; totalUs: number; shades: Map<number, number>; loading: boolean; ok: boolean; hl: EventHighlight }) {
  const actions = useActions()
  const led = responseLedger(rows, RESPONSE_ROWS)
  const waits = () => actions.setView('waits')
  const un = led.residual
  return (
    <section className="ovc-panel ovc-resp" aria-labelledby="ovc-resp-h">
      <header className="ovc-head"><h2 id="ovc-resp-h">Response profile</h2><span className="ovc-dim">by event, largest first</span>
        <span className="tools"><button className="link" onClick={waits}>all waits</button></span></header>
      {/* a newer snapshot of the same scope (live follow) keeps the last profile until its own arrives: the values swap in place */}
      {loading ? <p className="ovc-pad muted small"><Shimmer>Loading selection profile…</Shimmer></p>
        : !ok ? <p className="ovc-pad muted small">Profile of the selection unavailable.</p>
        : <>
          <div className="ovc-lead ovc-bar"><Axis totalUs={totalUs} /><Track rows={rows} totalUs={totalUs} shades={shades} hl={hl} /></div>
          <div className="ovc-scroll">
            <table className="ovc-table">
              <thead><tr><th scope="col">Resource</th><th scope="col">Time</th><th scope="col">% trace</th><th scope="col">Count</th><th scope="col" title="the longest single wait">Max</th></tr></thead>
              <tbody>
                {led.top.map((r) => {
                  const isEvent = r.event !== NONE
                  const avg = r.count > 0 ? `avg ${fmtDur(r.us / r.count)}` : ''
                  return (
                    <tr key={r.label} className={isEvent ? 'ev-row' + (hl.event === r.event ? ' hl' : '') : undefined}
                      title={[`${r.label}: ${fmtDur(r.us)}`, r.count ? `${fmtInt(r.count)} ${r.role === 'idle' && /message from client/.test(r.label) ? 'round trips' : 'waits'}` : '', avg].filter(Boolean).join(', ')}>
                      <td><span className="ev-cell"><span className="ovc-name"><i className="swatch" style={{ background: rowColor(r, shades) }} />{r.label}</span>{isEvent && <EventActions event={r.event} name={r.label} hl={hl} />}</span></td>
                      <td><SoftText text={fmtDur(r.us)} align="end" /></td>
                      <td><SoftText text={fmtPct(r.us, totalUs)} align="end" /></td>
                      <td><SoftText text={r.kind === 'cpu' || !r.count ? '—' : fmtInt(r.count)} align="end" /></td>
                      <td><SoftText text={r.kind === 'cpu' || !r.count ? '—' : fmtDur(r.maxUs)} align="end" /></td>
                    </tr>
                  )
                })}
                {led.rest.length > 0 && (
                  <tr className="ovc-pick ovc-restrow" onClick={waits} tabIndex={0} onKeyDown={keyClick(waits)} title="open the Waits view">
                    <td><span className="ovc-name"><i className="swatch rest" />{led.rest.length} other event{led.rest.length === 1 ? '' : 's'}</span></td>
                    <td>{fmtDur(led.restUs)}</td><td>{fmtPct(led.restUs, totalUs)}</td><td>{led.restCount ? fmtInt(led.restCount) : '—'}</td><td>—</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {un && (
            <footer className="ovc-residual" title="the response time minus CPU and the recorded waits: time the trace does not account for (instrumentation gaps, CPU not yet reported, clock rounding); negative when they overlap">
              <span className="ovc-name"><i className="swatch unaccounted" />Unaccounted</span>
              <b><SoftText text={`${un.us < 0 ? '−' : ''}${fmtDur(Math.abs(un.us))}`} /></b>
              <span className="ovc-dim">{fmtPct(Math.abs(un.us), totalUs)} · response time minus CPU and recorded waits</span>
            </footer>
          )}
        </>}
    </section>
  )
}

const SEV_ORDER: Severity[] = ['serious', 'notable', 'info']

/** The statements with the most response time: a profile bar each, their findings, the rest folded into a link. */
export function TopSqlPanel({ doc, ss, stmts, totalUs, windowed, loading }: { doc: TraceDoc; ss: ScopedStatements; stmts: StmtStats[]; totalUs: number; windowed: boolean; loading: boolean }) {
  const actions = useActions()
  const source = sourceOf(doc)
  const [expanded, setExpanded] = useState(false)
  const limit = expanded ? TOP_SQL : COMPACT_SQL
  const top = stmts.slice(0, limit)
  const scope = useScope(doc)
  const roles = useSourceQuery(source, `roles:${scopeKey(scope)}`, (signal) => source.stmtRoles(scope, signal), 'roles').data
  const topIds = top.map((s) => s.id)
  const waits = useSourceQuery(source, `waits:${topIds.join(',')}:${scopeKey(scope)}`, (signal) => (source.ready && topIds.length ? source.stmtWaits(topIds, 3, scope, signal) : null)).data
  const findings = useScopedFindings(doc).findings
  const rest = stmts.slice(limit)
  const restUs = rest.reduce((a, s) => a + responseUs(s), 0)
  const lead = topShare(stmts, totalUs, LEAD_SQL)
  // the bars share one axis: the largest statement's time (capped at the scope's), so the column reads at its narrow width
  const axisUs = top.length ? Math.min(totalUs, responseUs(top[0])) || totalUs : totalUs
  const all = () => actions.setView('statements')
  return (
    <section className="ovc-panel ovc-sql" aria-labelledby="ovc-sql-h">
      <header className="ovc-head"><h2 id="ovc-sql-h">Top SQL</h2>
        <span className="ovc-dim">incl. recursive children and idle between calls{ss.narrowed ? ` · ${ss.inScope} of ${ss.total} in scope` : ''}</span>
        <span className="tools"><button className="link" onClick={all}>all {stmts.length} statements</button></span></header>
      {ss.notice && <p className="ovc-pad callout">{ss.notice}</p>}
      {ss.narrowed && windowed && <p className="ovc-pad small muted">Calls overlapping the window count whole; percentages use the response time inside the window and can exceed 100%.</p>}
      {loading ? <p className="ovc-pad muted small"><Shimmer>Loading selection statistics…</Shimmer></p> : <>
        {lead && lead.k > 0 && (
          <div className="ovc-lead"><strong><SoftText text={fmtPct(lead.us, totalUs, 0)} /></strong>
            <span>of {windowed ? 'window ' : ''}response time in the top {lead.k === 1 ? 'statement' : `${lead.k} statements`}{lead.share > 1 ? ' (statement totals can overlap)' : ''}</span></div>
        )}
        <div className="ovc-scroll">
          <table className="ovc-table ovc-rank">
            <thead><tr><th scope="col">SQL ID</th><th scope="col">Response profile</th><th scope="col">Time</th><th scope="col">% trace</th><th scope="col">Execs</th></tr></thead>
            <tbody>
              {top.map((st) => {
                const s = doc.statements[st.id]
                const resp = responseUs(st)
                const bar = barParts(quickSegments(doc, st, roles).filter((x) => x.us > 0), axisUs, resp)
                const own = findings.filter((f) => f.statement === st.id)
                const sev = SEV_ORDER.find((v) => own.some((f) => f.severity === v))
                const open = () => actions.selectStmt(st.id)
                return (
                  <tr key={st.id} className="ovc-pick" onClick={open} tabIndex={0} onKeyDown={keyClick(open)}>
                    <td className="ovc-sqlcell">
                      <span className="ovc-sqlid"><StmtLink doc={doc} id={st.id} />
                        {sev && <span className={`badge ${sev}`} title={own.map((f) => `${f.severity}: ${f.title}`).join('\n')}>{own.length === 1 ? own[0].title : `${own.length} findings`}</span>}</span>
                      <span className="ovc-sub mono" title={s.text}>{preview(s.text, 160)}</span>
                      <span className="ovc-sub ovc-note"><Note doc={doc} st={st} waits={waits?.get(st.id)} /></span>
                    </td>
                    <td>
                      <div className={'ovc-sbar' + (bar.over ? ' over' : '')} title={bar.over ? `${fmtPct(resp, totalUs)} of the response time: the bar is cut at the end of the axis` : undefined}>
                        {bar.parts.map((x) => <i key={x.role} style={{ width: `${x.pct}%`, background: `var(--c-${x.role})` }} title={`${x.label} ${fmtDur(x.us)}`} />)}
                      </div>
                    </td>
                    <td><SoftText text={fmtDur(resp)} align="end" /></td>
                    <td title={shareNote(responseShare(st, totalUs))}><SoftText text={fmtPct(resp, totalUs)} align="end" /></td>
                    <td><SoftText text={fmtInt(st.executions)} align="end" /></td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        {stmts.length > COMPACT_SQL && (
          <footer className="ovc-residual">
            {rest.length > 0 && <><span>{rest.length} more statement{rest.length === 1 ? '' : 's'}</span><b>{fmtDur(restUs)}</b><span className="ovc-dim">{fmtPct(restUs, totalUs)}</span></>}
            <button type="button" className="link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {expanded ? 'Show fewer' : `Show top ${Math.min(stmts.length, TOP_SQL)}`}
            </button>
          </footer>
        )}
      </>}
    </section>
  )
}
