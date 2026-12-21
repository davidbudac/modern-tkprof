import { useConsoleLayout } from './consoleLayout'
import { StmtLink } from '../components/StmtLink'
import { scopeKey, waitScopeKey } from '../data/scopedstmts'
import { useMemo } from 'react'
import type { TraceDoc } from '../data/doc'
import type { EventAgg } from '../data/types'
import type { ScopeProfile } from '../data/derive'
import { fmtDur, fmtInt, fmtPct, preview } from '../data/format'
import { scopeNarrows, scopeOf } from '../state/store'
import { useStore, useActions } from '../state/session'
import { sourceOf, useSourceQuery, type QueryState } from '../data/source'
import { DataTable, type Column } from '../components/DataTable'
import { roleOfClass } from '../components/colors'
import { EventFilterAction } from './eventHighlight'

export function Waits({ doc }: { doc: TraceDoc }) {
  const consoleLayout = useConsoleLayout()
  const actions = useActions()
  const state = useStore((s) => s)
  const sel = state.selection.event
  const source = sourceOf(doc)
  const scope = scopeOf(state)
  // no `keep`: another selection's numbers are never shown as this one's (a live refresh of the same key still keeps them)
  const profile = useSourceQuery(source, `profile:${waitScopeKey(scope)}`,
    (signal) => source.profile(scope, signal))
  const view = waitsView(scopeNarrows(scope), profile)
  const rows = useMemo<EventAgg[]>(() => {
    if (!view.profile) return view.loading ? [] : doc.stats.events
    return aggsOf(doc, view.profile)
  }, [doc, view.profile, view.loading])
  const total = rows.reduce((a, r) => a + r.us, 0)
  // with the event filter on, the events it leaves out stay listed below, so that any of them can be added to it
  const unfiltered = useMemo(() => ({ ...scope, events: null }), [scope])
  const everything = useSourceQuery(source, scope.events ? `profile:${waitScopeKey(unfiltered)}` : 'none',
    (signal) => (scope.events ? source.profile(unfiltered, signal) : null))
  const others = useMemo(() => (scope.events && view.profile && everything.data && !everything.stale
    ? leftOutEvents(aggsOf(doc, everything.data), rows) : []), [doc, scope.events, view.profile, everything.data, everything.stale, rows])
  const cols: Column<EventAgg>[] = [
    { key: 'n', header: 'Event', render: (r) => <EventCell r={r} />, sort: (r) => r.name, className: 'clip', width: '22rem' },
    { key: 'cls', header: 'Class', render: (r) => <span className="dim">{r.class || '?'}</span>, sort: (r) => r.class },
    { key: 'us', header: 'Time', align: 'end', render: (r) => fmtDur(r.us), sort: (r) => r.us, bar: true },
    { key: 'pct', header: consoleLayout ? '% waits' : '%', align: 'end', title: 'share of all wait time', render: (r) => fmtPct(r.us, total), sort: (r) => r.us },
    { key: 'spct', header: consoleLayout ? '% trace' : '% span', align: 'end', title: 'share of the trace span', render: (r) => fmtPct(r.us, doc.spanUs()), sort: (r) => r.us },
    { key: 'c', header: 'Count', align: 'end', render: (r) => fmtInt(r.count), sort: (r) => r.count },
    { key: 'avg', header: 'Avg', align: 'end', render: (r) => fmtDur(r.us / r.count), sort: (r) => r.us / r.count },
    { key: 'min', header: 'Min', align: 'end', render: (r) => fmtDur(r.minUs), sort: (r) => r.minUs },
    { key: 'max', header: 'Max', align: 'end', render: (r) => fmtDur(r.maxUs), sort: (r) => r.maxUs },
  ]
  const outCols = cols.filter((c) => c.key !== 'pct' && c.key !== 'spct') // shares of the filtered total and span say nothing here
    .map((c) => (c.key === 'n' ? { ...c, render: (r: EventAgg) => <EventCell r={r} shown /> } : c))
  const hint = view.loading ? "the selection's wait profile is on its way"
    : `${rows.length} events · ${fmtDur(total)} total${view.notice ? ' · whole trace' : ''}`
  const selected = rows.find((r) => r.event === sel)
  return (
    <>
      <section className="section" aria-busy={view.loading}>
        <header><h2>Wait events</h2><span className="hint">{hint}</span>
          <span className="tools"><button aria-pressed={!state.includeIdle} onClick={() => actions.toggleIdle()}>hide idle</button></span></header>
        {view.notice && <p className="callout">{view.notice}</p>}
        <DataTable label="Wait events by event" columns={cols} rows={rows} rowKey={(r) => r.event} defaultSort={{ key: 'us', dir: 'desc' }} maxHeight="calc(100dvh - 12rem)"
          selectedKey={sel} onRowClick={(r) => actions.selectEvent(r.event)} empty={view.loading ? 'Loading the wait profile of the selection…' : undefined} />
      </section>
      {others.length > 0 && (
        <section className="section waits-out">
          <header><h2>Other events</h2><span className="hint">{others.length} not in the filtered calls · numbers without the event filter</span></header>
          <DataTable label="Events outside the event filter" columns={outCols} rows={others} rowKey={(r) => r.event} defaultSort={{ key: 'us', dir: 'desc' }} />
        </section>
      )}
      {consoleLayout && selected && source.ready && <EventStatements doc={doc} event={selected} scope={scope} fallback={!!view.notice} />}
    </>
  )
}

/** A profile's events as the table's rows. */
const aggsOf = (doc: TraceDoc, p: ScopeProfile): EventAgg[] =>
  p.events.map((a) => { const ev = doc.events[a.key]; return { event: a.key, name: ev.name, class: ev.class, idle: ev.idle, count: a.count, us: a.sum, minUs: a.min, maxUs: a.max } })

/** The events of the scope without the event filter that the filtered table (`kept`) does not list (pure). */
export function leftOutEvents(all: readonly EventAgg[], kept: readonly Pick<EventAgg, 'event'>[]): EventAgg[] {
  const has = new Set(kept.map((r) => r.event))
  return all.filter((r) => !has.has(r.event))
}

/** An event's name with its filter button (`shown`: not only while the row is hovered). */
function EventCell({ r, shown }: { r: EventAgg; shown?: boolean }) {
  return (
    <span className="ev-cell"><span className="evname" title={r.name}><i className="swatch" style={{ background: `var(--c-${roleOfClass(r.class, r.idle)})` }} /><span>{r.name}</span></span>
      <EventFilterAction event={r.event} name={r.name} shown={shown} /></span>
  )
}

/** Keep SQL links next to the event list while the inspector shows its time distribution. */
function EventStatements({ doc, event, scope, fallback }: { doc: TraceDoc; event: EventAgg; scope: ReturnType<typeof scopeOf>; fallback: boolean }) {
  const source = sourceOf(doc)
  const actions = useActions()
  const q = useSourceQuery(source, `eventSql:${event.event}:${scopeKey(scope)}`, (signal) => source.waitsBy(event.event, scope, 'stmt', 12, signal))
  return (
    <section className="section" aria-busy={q.loading}>
      <header><h2>SQL by wait time</h2><span className="hint">{event.name} · top 12 in current scope</span>
        <span className="tools"><button className="link" onClick={() => actions.setView('statements')}>Statements →</button></span>
      </header>
      {q.error ? <p className="callout">{q.error}</p> : (
        <DataTable label="SQL by wait time" rows={q.data ?? []} rowKey={(a) => a.key}
          empty={q.loading ? 'Loading…' : 'No statements for this event in the selection.'}
          onRowClick={(a) => { if (doc.statements[a.key]) actions.selectStmt(a.key) }}
          defaultSort={{ key: 'time', dir: 'desc' }}
          columns={[
            { key: 'sql', header: 'SQL ID', render: (a) => doc.statements[a.key] ? <StmtLink doc={doc} id={a.key} /> : 'No cursor' },
            { key: 'text', header: 'Statement', className: 'clip', render: (a) => preview(doc.statements[a.key]?.text ?? '', 100) },
            { key: 'time', header: 'Time', align: 'end', sort: (a) => a.sum, bar: true, render: (a) => fmtDur(a.sum) },
            { key: 'share', header: '% of event', align: 'end', sort: (a) => a.sum, render: (a) => fallback ? '–' : fmtPct(a.sum, event.us) },
            { key: 'count', header: 'Count', align: 'end', sort: (a) => a.count, render: (a) => fmtInt(a.count) },
          ]} />
      )}
    </section>
  )
}

export interface WaitsView {
  /** the profile of the current scope; undefined = none (loading, failed, or not available: the table shows the whole trace) */
  profile: ScopeProfile | undefined
  /** the scope's profile is on its way: the table is empty meanwhile, never another scope's or the whole trace's numbers */
  loading: boolean
  /** why the whole trace's waits are shown although the scope narrows it (null = they are not, or nothing narrows) */
  notice: string | null
}

/**
 * What the Waits table shows for its profile query (pure): the profile of the current key; an empty, pending table while it
 * loads (another scope's profile, `stale`, is never shown); when it failed or the source has none, the whole trace's events,
 * with a notice saying so when the scope narrows the trace (never a silent fallback).
 */
export function waitsView(narrows: boolean, q: QueryState<ScopeProfile | null>): WaitsView {
  if (q.data && !q.stale) return { profile: q.data, loading: false, notice: null }
  if (q.loading) return { profile: undefined, loading: true, notice: null }
  const notice = !narrows ? null
    : q.error ? `Wait profile of the selection unavailable (${q.error}): showing the whole trace.`
    : 'The waits of the selection are not available for this trace: showing the whole trace.'
  return { profile: undefined, loading: false, notice }
}
