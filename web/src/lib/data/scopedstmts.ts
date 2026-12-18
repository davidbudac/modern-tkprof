// The statement table the views show: `doc.stats.statements` for the whole trace, the statistics of the scope when a time window,
// a context selection or a file selection narrows it (asked from the source: the engine's `api/statements`, or computed from
// the fact columns).
import { useMemo } from 'react'
import { ctxKey, selectionSpan } from './fileset'
import { eventsKey } from './eventkeep'
import { responseBaseUs } from './response'
import type { TraceDoc } from './doc'
import type { ID, StmtStats } from './types'
import { scopeNarrows, scopeOf, type Scope, type TimeWindow } from '../state/store'
import { useStore } from '../state/session'
import { sourceOf, useSourceQuery } from './source'

/** The window, context and event filter as a cache key (the idle toggle is not part of it: calls and statement lists ignore it). Every query of a scope is keyed with it. */
export function scopeKey(scope: Pick<Scope, 'window' | 'events'> & { contexts: ReadonlySet<ID> | null }): string {
  return `${scope.window ? `${scope.window.startTim}:${scope.window.endTim}` : ''}|${ctxKey(scope.contexts)}${scope.events ? `|e${eventsKey(scope.events)}` : ''}`
}

/** `scopeKey` with the idle toggle, for the queries of waits. */
export const waitScopeKey = (scope: Scope): string => `${scopeKey(scope)}|${scope.includeIdle ? 1 : 0}`

/** `withWindow: false` leaves the store's window out (the lanes); `window` replaces it (null = none; keep the object stable: it is a memo key). */
export interface ScopeOpts { withWindow?: boolean; window?: TimeWindow | null }

/**
 * The scope the views query the source with: the store's window, the effective contexts (explicit selection and selected
 * files), the idle toggle. `withWindow: false` leaves the window out (the lanes), `window` replaces it (the zoomed lanes).
 */
export function useScope(doc: TraceDoc, opts: ScopeOpts = {}): Scope {
  const stateWindow = useStore((s) => s.window)
  const window = opts.window !== undefined ? opts.window : opts.withWindow === false ? null : stateWindow
  const files = useStore((s) => s.files)
  const contexts = useStore((s) => s.contexts)
  const events = useStore((s) => s.events)
  const includeIdle = useStore((s) => s.includeIdle)
  return useMemo(() => scopeOf({ doc, window, files, contexts, events, includeIdle }), [doc, window, files, contexts, events, includeIdle])
}

/**
 * The time axis of the lanes and the chart: the range of the selected files / sessions (`selectionSpan`), else the whole trace.
 * `base` is the first tim, `span` the length in µs; `narrowed` says the axis is shorter than the trace's (the minimap then shades it).
 */
export function useAxis(doc: TraceDoc): { base: number; span: number; narrowed: boolean } {
  const files = useStore((s) => s.files)
  const contexts = useStore((s) => s.contexts)
  return useMemo(() => {
    const r = selectionSpan(doc, files, contexts)
    const span = Math.max(0, r.lastTim - r.firstTim)
    return { base: r.firstTim, span, narrowed: r.firstTim > doc.span.firstTim || r.lastTim < doc.span.lastTim }
  }, [doc, files, contexts])
}

export interface ScopedStatements {
  /** per statement id, in id order: the scope's numbers when `narrowed`, else the whole trace's */
  stats: StmtStats[]
  /** `stats` are the numbers of the scope (statements with no call in scope have `allCalls.count` 0) */
  narrowed: boolean
  /** the scope narrows the trace but its numbers are on their way (`stats` are the whole trace's until then) */
  loading: boolean
  /** `loading` with nothing of the scope to show yet: a view that lists statements should list none rather than the whole trace's */
  pending: boolean
  /** why the whole-trace table is shown although the scope narrows it */
  notice: string | null
  /** statements with calls in scope / in the trace */
  inScope: number
  total: number
}

/** The statement is in the scope: it has a call there, or, with an event filter, only waits between its calls (the filter on SQL*Net message from client keeps no call). */
export const stmtInScope = (s: Pick<StmtStats, 'allCalls' | 'idleUs'>, scope: Pick<Scope, 'events'>): boolean => s.allCalls.count > 0 || (!!scope.events && s.idleUs > 0)

/** Statements with calls (or errors) in the whole trace. */
const hasWork = (s: StmtStats) => s.allCalls.count > 0 || s.errors > 0

/**
 * `withWindow: false` leaves the time window out (the Overview lanes and the Timeline pick their statements by the files and
 * contexts only: dragging a window there must not change the rows); `window` picks them over that range instead (the zoomed lanes).
 */
export function useScopedStatements(doc: TraceDoc, opts: ScopeOpts = {}): ScopedStatements {
  const scope = useScope(doc, opts)
  const narrows = scopeNarrows(scope)
  const source = sourceOf(doc)
  const key = `stmts:${scopeKey(scope)}`
  // Never retain another scope's totals: its numerator would be paired with this scope's response-time base.
  // useSourceQuery still retains the same key across live snapshots of the same lineage.
  const q = useSourceQuery(source, narrows ? key : 'stmts:all', (signal) => (narrows ? source.statements(scope, signal) : null))
  const base = doc.stats.statements
  const total = useMemo(() => base.filter(hasWork).length, [base])
  if (!narrows) return { stats: base, narrowed: false, loading: false, pending: false, notice: null, inScope: total, total }
  if (q.data) return { stats: q.data, narrowed: true, loading: q.loading, pending: false, notice: null, inScope: q.data.filter((s) => stmtInScope(s, scope)).length, total }
  const notice = q.loading ? null
    : q.error ? `Statistics of the selection unavailable (${q.error}): the numbers are for the whole set.`
    : 'This engine does not answer statistics for a selection: the numbers are for the whole set.'
  return { stats: base, narrowed: false, loading: q.loading, pending: q.loading, notice, inScope: total, total }
}

/** `responseBaseUs` of a scope: with an event filter its profile is asked for (0, so no percentage, until it is there). */
export function useResponseBase(doc: TraceDoc, scope: Scope, narrowed: boolean): number {
  const source = sourceOf(doc)
  const ask = narrowed && !!scope.events
  const q = useSourceQuery(source, ask ? `profile:${waitScopeKey(scope)}` : 'profile:-', (signal) => (ask ? source.profile(scope, signal) : null))
  return useMemo(() => responseBaseUs(doc, scope, narrowed, q.data), [doc, scope, narrowed, q.data])
}
