// The app-wide event filter over the fact columns: the in-browser twin of the engine's `analyze.EventKeep`.
import type { TraceDoc } from './doc'
import type { ID } from './types'

/**
 * The rows the wait events of the filter keep: the calls one of them happened in (whole: their own time and all their waits), and
 * the events' own waits. A wait between calls is kept only for itself: it belongs to no call, and keeps none.
 */
export interface EventKeep {
  call(i: number): boolean
  wait(i: number): boolean
}

/** bit of `waits.flags`: the wait is between calls */
export const BETWEEN = 1

const cache = new WeakMap<TraceDoc, { key: string; keep: EventKeep }>()

export function eventKeep(doc: TraceDoc, events: ReadonlySet<ID>): EventKeep {
  const key = eventsKey(events)
  const hit = cache.get(doc)
  if (hit?.key === key) return hit.keep
  const w = doc.waits
  const calls = new Uint8Array(doc.calls.n)
  for (let i = 0; i < w.n; i++) if (events.has(w.event[i]) && !(w.flags[i] & BETWEEN) && w.call[i] >= 0) calls[w.call[i]] = 1
  const keep: EventKeep = {
    call: (i) => calls[i] === 1,
    wait: (i) => events.has(w.event[i]) || (!(w.flags[i] & BETWEEN) && w.call[i] >= 0 && calls[w.call[i]] === 1),
  }
  cache.set(doc, { key, keep })
  return keep
}

/** The event filter as a cache key and as the engine's `events` parameter; '' without one. */
export const eventsKey = (events: ReadonlySet<ID> | null): string => (events ? [...events].sort((a, b) => a - b).join(',') : '')
