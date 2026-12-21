// What the remote file lists show of the files themselves (DESIGN § Peeking at remote files): a quick read of the start and end of a
// trace file on an ssh host (`POST /engine/connections/{id}/peek`), asked for only the rows that are in view or ticked, a few at a
// time, and stopped when the connection fails. The queue is framework-free so that its rules can be tested; `RemoteFileList` draws.

import type { Peek } from '../workspace/folderPick'
import { EngineError, errorText, type RemoteEntry } from './api'

/** Paths per request: small, so that the first rows of a screen fill in before the last are read. */
export const PEEK_BATCH = 4
/** Requests in flight at once (the engine reads four files at once per connection, whatever the number of requests). */
export const PEEK_PARALLEL = 2
/** Ticked rows that are out of view and still read: "select all" in a directory of thousands does not read them all. */
export const PEEK_TICKED = 48
/** The wait after the rows in view change before the new ones are asked for: scrolling past a row does not read it. */
export const PEEK_SETTLE_MS = 120

/**
 * Only trace files are read: a directory holds mostly other files (.trm, .log, .xml, ...), and a link is not followed. A gzipped trace
 * (x.trc.gz) is read from its first bytes; any other compressed file (.zip, x.log.gz) is not asked for: the engine answers it from the listing alone.
 */
export const peekable = (e: RemoteEntry): boolean => !e.dir && !e.link && /\.trc(\.gz)?$/i.test(e.name)

/** What a summary was read for: the size and time the listing gave, so a file that has changed is read again. */
export const stampOf = (e: Pick<RemoteEntry, 'size' | 'modTime'>): string => `${e.size}\u0000${e.modTime}`

/** The rows to read, in this order: those in view (in the order they are shown), then ticked ones out of view (at most `PEEK_TICKED`). */
export function wantedPaths(shown: readonly RemoteEntry[], inView: ReadonlySet<string>, ticked: ReadonlySet<string>): RemoteEntry[] {
  const view = shown.filter((e) => peekable(e) && inView.has(e.path))
  const more = shown.filter((e) => peekable(e) && ticked.has(e.path) && !inView.has(e.path)).slice(0, PEEK_TICKED)
  return [...view, ...more]
}

/** The request for `paths` (the engine's peek route on one connection); the answer has one summary per path, in order. */
export type PeekCall = (paths: string[], signal: AbortSignal) => Promise<Peek[]>

interface Flight {
  paths: Set<string>
  ctl: AbortController
}

/**
 * The summaries read so far and the requests that read more. `want` says which rows are wanted now; the queue asks for those without a
 * summary (of the same size and time) in batches, `PEEK_PARALLEL` requests at a time, and aborts a request when none of its rows is wanted
 * any more (another directory, a filter, a scroll). The first failure of a request stops the queue (`stopped` has the message, one for the
 * whole list) until `retry`; a row that could not be read is that row's own error and does not stop it.
 */
export class PeekQueue {
  /** summaries by path, each with the stamp of the listing entry it was read for */
  private got = new Map<string, { stamp: string; peek: Peek }>()
  private flights = new Set<Flight>()
  private want_: RemoteEntry[] = []
  private wantSet = new Set<string>()
  private gone = false
  /** why the queue stopped, or null */
  stopped: string | null = null
  /** requests sent (a count for the tests and the docs) */
  requests = 0

  constructor(
    private call: PeekCall,
    private changed: () => void,
    private opts: { batch?: number; parallel?: number } = {},
  ) {}

  /** The summary of `e`, if it has been read for the file as listed now. */
  peekOf(e: Pick<RemoteEntry, 'path' | 'size' | 'modTime'>): Peek | null {
    const g = this.got.get(e.path)
    return g && g.stamp === stampOf(e) ? g.peek : null
  }

  /** Whether `path` is being (or about to be) read: the row shows "reading…". */
  reading(path: string): boolean {
    return !this.stopped && this.wantSet.has(path)
  }

  /** The rows wanted now, in priority order (replaces the last call). Requests for rows no longer wanted are aborted. */
  want(entries: readonly RemoteEntry[]): void {
    if (this.gone) return
    this.want_ = entries.filter(peekable)
    this.wantSet = new Set(this.want_.map((e) => e.path))
    for (const f of [...this.flights]) {
      if (![...f.paths].some((p) => this.wantSet.has(p))) {
        f.ctl.abort()
        this.flights.delete(f)
      }
    }
    this.pump()
    this.changed()
  }

  /** Reads again after a stop. */
  retry(): void {
    if (this.gone) return
    this.stopped = null
    this.pump()
    this.changed()
  }

  /** Aborts every request; the queue is not used again. */
  dispose(): void {
    this.gone = true
    for (const f of this.flights) f.ctl.abort()
    this.flights.clear()
  }

  private inFlight(path: string): boolean {
    for (const f of this.flights) if (f.paths.has(path)) return true
    return false
  }

  private pump(): void {
    const batch = this.opts.batch ?? PEEK_BATCH
    const parallel = this.opts.parallel ?? PEEK_PARALLEL
    while (!this.stopped && !this.gone && this.flights.size < parallel) {
      const todo = this.want_.filter((e) => this.peekOf(e) === null && !this.inFlight(e.path)).slice(0, batch)
      if (!todo.length) return
      void this.send(todo)
    }
  }

  private async send(todo: RemoteEntry[]): Promise<void> {
    const flight: Flight = { paths: new Set(todo.map((e) => e.path)), ctl: new AbortController() }
    this.flights.add(flight)
    this.requests++
    try {
      const files = await this.call(
        todo.map((e) => e.path),
        flight.ctl.signal,
      )
      if (flight.ctl.signal.aborted || this.gone) return
      const stamps = new Map(todo.map((e) => [e.path, stampOf(e)]))
      for (const p of files) {
        const stamp = stamps.get(p.path)
        if (stamp !== undefined) this.got.set(p.path, { stamp, peek: p })
      }
    } catch (e) {
      if (flight.ctl.signal.aborted || this.gone || (e as Error)?.name === 'AbortError') return
      // a failure of the connection (a refused login, a host that is gone, a cancelled prompt) is one message for the list, not one per row
      this.stopped = stopText(e)
      for (const f of this.flights) if (f !== flight) f.ctl.abort()
      this.flights.clear()
    } finally {
      this.flights.delete(flight)
    }
    if (this.gone) return
    this.pump()
    this.changed()
  }
}

/** The line shown when the queue stops. */
export function stopText(e: unknown): string {
  if (e instanceof EngineError && e.code === 'cancelled') return 'the login was cancelled'
  return errorText(e)
}
