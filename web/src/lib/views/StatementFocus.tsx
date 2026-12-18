import { StatementWaitRows } from './StatementContext'
import type { TraceDoc } from '../data/doc'
import type { ID, StmtStats } from '../data/types'
import type { Scope } from '../state/store'
import { fmtCompact, fmtDur, fmtInt, fmtPct } from '../data/format'
import { useActions, useStore } from '../state/session'
import { sourceOf, useSourceQuery } from '../data/source'
import { scopeKey, useResponseBase } from '../data/scopedstmts'
import { responseShare, responseUs, shareNote } from '../data/response'
import { longestWait } from '../data/longestwait'
import { LineRef } from '../components/LineRef'

/** The console layout's response figures under the SQL: the same numbers the Response time section and the call table give. */
export function StmtMetrics({ doc, stats, narrowed, scope }: { doc: TraceDoc; stats: StmtStats; narrowed: boolean; scope: Scope }) {
  const total = responseUs(stats)
  const base = useResponseBase(doc, scope, narrowed)
  const cells: [string, string, string?][] = [
    ['Response', fmtDur(total)],
    [narrowed ? 'Selection share' : 'Trace share', fmtPct(total, base), shareNote(responseShare(stats, base))],
    ['Elapsed', fmtDur(stats.elapsed), 'time inside database calls'],
    ['CPU', fmtDur(stats.cpu)],
    ['Waits', fmtDur(stats.waitUs), 'waits inside calls'],
    ['Idle', fmtDur(stats.idleUs), 'idle time between calls'],
    ['Executions', fmtInt(stats.executions)],
    ['Rows', fmtCompact(stats.allCalls.rows)],
  ]
  return (
    <dl className="stmt-metrics" aria-label="Response figures">
      {cells.map(([k, v, t]) => <div key={k} title={t}><dt>{k}</dt><dd>{v}</dd></div>)}
    </dl>
  )
}

/**
 * The console layout's jump card: the statement's longest non-idle wait (of its top events) with a button to its trace line,
 * and the slowest execution (its Dialogue, as the Dialogue view button opens it).
 */
export function StatementBreakdown({ doc, id, stats, scope, onSlowest }: { doc: TraceDoc; id: ID; stats: StmtStats; scope: Scope; onSlowest?: () => void }) {
  const actions = useActions()
  const source = sourceOf(doc)
  const available = useStore((s) => s.linesAvailable)
  const tab = useStore((s) => s.linesApi && !!s.doc?.slice)
  const toTab = useStore((s) => s.lineRefTarget === 'view')
  // /api/stmt/waits accepts at most 50 events. Share this request with the six visible rows.
  const q = useSourceQuery(source, `longest:${id}:${scopeKey(scope)}`, (signal) => (source.ready ? source.stmtWaits([id], 50, scope, signal) : null), `longest:${id}`)
  const waits = q.stale ? [] : q.data?.get(id) ?? []
  const w = longestWait(waits)
  const file = w?.maxFile ?? doc.fileOfStmt(id)
  // as a LineRef opens a line: the Trace tab or the drawer, as the setting says (Shift: the other one)
  const open = (e: { shiftKey: boolean }) => {
    if (!w) return
    const view = tab && (toTab !== e.shiftKey || !available)
    if (view) actions.openLinesAt(file, w.maxLine); else actions.openLines(w.maxLine, file)
  }
  const canOpen = available || tab
  return (
    <div className="stmt-breakdown">
      <div className="stmt-waits-slot"><StatementWaitRows doc={doc} id={id} waits={waits.slice(0, 6)} /></div>
      {(w || onSlowest || q.error) && (
        <section className="stmt-focus" aria-label="Longest wait and slowest execution">
          <header><h3>{waits.length === 50 ? 'Longest wait in top 50 events' : 'Longest wait'}</h3>{w && <LineRef line={w.maxLine} file={file} />}</header>
          {w ? (
            <>
              <b className="stmt-focus-us">{fmtDur(w.maxUs)}</b>
              <span className="stmt-focus-ev"><i className="swatch" style={{ background: `var(--c-${w.role})` }} />{w.name}</span>
              <small className="dim">{fmtInt(w.count)} wait{w.count === 1 ? '' : 's'} of this event · {fmtDur(w.us)} in all</small>
              {canOpen && (
                <button type="button" className="stmt-focus-go" onClick={(e) => open(e)}
                  title={`the longest single non-idle wait of the statement's top wait events, at line ${fmtInt(w.maxLine)}${tab && available ? (toTab ? ' (Shift: in the drawer)' : ' (Shift: in the Trace tab)') : ''}`}>
                  Open in Trace ↗</button>
              )}
            </>
          ) : <p className="small muted">{q.error ? 'Wait details unavailable.' : q.loading ? 'Loading…' : 'No non-idle waits with a trace line.'}</p>}
          {onSlowest && stats.executions > 0 && (
            <button type="button" className="quiet stmt-focus-exec" onClick={onSlowest} title="the slowest execution: its Dialogue, in the Executions section">
              Slowest execution{stats.executions > 1 ? ` of ${fmtInt(stats.executions)}` : ''} ↓</button>
          )}
        </section>
      )}
    </div>
  )
}
