import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { fmtBytes } from '@lib/data/format'
import { useConnections } from './ConnectionsProvider'
import { errorText, remoteApi, type RemoteEntry, type RemoteListing } from './api'
import type { Entry } from './model'
import { PeekSub } from '../workspace/PeekSub'
import { fmtEnd, fmtSpan, fmtStamp, partialTitle, peekSessions, sessionsTitle } from '../workspace/folderPick'
import { PEEK_SETTLE_MS, PeekQueue, peekable, wantedPaths } from './remotePeek'
import { COMPRESSED_TITLE, compressedKind } from './remoteActions'
import './connections.css'

type SortKey = 'name' | 'size' | 'modTime'

/** The last directory per connection (a UI preference, kept in the webview's localStorage). */
const LAST_KEY = 'mtkprof.connections.lastPaths'
const lastPaths = {
  all(): Record<string, string> {
    try {
      return JSON.parse(localStorage.getItem(LAST_KEY) ?? '{}') as Record<string, string>
    } catch {
      return {}
    }
  },
  get(id: string): string | undefined {
    return this.all()[id]
  },
  set(id: string, path: string) {
    localStorage.setItem(LAST_KEY, JSON.stringify({ ...this.all(), [id]: path }))
  },
}
const isTrace = (e: RemoteEntry) => !e.dir && /\.trc(\.gz)?$/i.test(e.name)

function fmtTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleString(undefined, { year: sameYear ? undefined : 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/** Parent directory of a remote (POSIX) path. */
export function parentOf(path: string): string {
  const p = path.replace(/\/+$/, '')
  const i = p.lastIndexOf('/')
  if (i <= 0) return '/'
  return p.slice(0, i)
}

/** Breadcrumb segments: [label, path] from the root. */
export function crumbs(path: string): [string, string][] {
  const abs = path.startsWith('/')
  const parts = path.split('/').filter(Boolean)
  const out: [string, string][] = abs ? [['/', '/']] : []
  parts.forEach((p, i) => out.push([p, (abs ? '/' : '') + parts.slice(0, i + 1).join('/')]))
  return out
}

/** What the list tells its footer: the files ticked, and how many there are (shown by the filter, and in the directory). */
export interface RemoteChoice {
  chosen: RemoteEntry[]
  shown: number
  total: number
  clear(): void
}

interface Props {
  conn: Entry
  /** the row of actions under the list (the Connections page: Fetch, Follow, Open; the open screen's picker: Open) */
  footer(c: RemoteChoice): ReactNode
  /** Enter, when the focus is on the list (not in a text field or on a button), with the files ticked */
  onEnter?(chosen: RemoteEntry[]): void
  /** a double click on a file; without it a double click ticks that file alone */
  onActivate?(e: RemoteEntry): void
  /**
   * Columns of what a quick read of each trace file found (traced from, to, for how long, sessions; DESIGN § Peeking at remote files),
   * asked for the rows in view and the ticked ones only. Sort and filter stay on the listing's own fields. Default on.
   */
  peeks?: boolean
}

/**
 * The files of an ssh connection's host to choose from: the candidate trace directories (`diag`), a path bar, a listing
 * with a filter, sort and ticks. Shared by the Connections page (fetch, follow, open) and the open screen's picker (open).
 */
export function RemoteFileList({ conn, footer, onEnter, onActivate, peeks = true }: Props) {
  const { run } = useConnections()
  const [dirs, setDirs] = useState<string[] | null>(null)
  const [diagError, setDiagError] = useState<string | null>(null)
  const [path, setPath] = useState(lastPaths.get(conn.id) ?? '')
  const [typed, setTyped] = useState(path)
  const [listing, setListing] = useState<RemoteListing | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'modTime', dir: -1 })
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const open = useCallback(
    async (p: string, signal?: AbortSignal) => {
      if (!p) return
      setLoading(true)
      setError(null)
      try {
        const l = await run(conn.id, (cl) => remoteApi.ls(cl, conn.id, p, signal))
        if (signal?.aborted) return
        setListing(l)
        setPath(l.path)
        setTyped(l.path)
        lastPaths.set(conn.id, l.path)
        setSelected(new Set())
      } catch (e) {
        if ((e as Error).name !== 'AbortError') setError(errorText(e))
      } finally {
        if (!signal?.aborted) setLoading(false)
      }
    },
    [run, conn.id],
  )

  // diag once per connection; then the last directory, or the first candidate
  useEffect(() => {
    const ac = new AbortController()
    setDirs(null)
    setDiagError(null)
    setListing(null)
    run(conn.id, (cl) => remoteApi.diag(cl, conn.id)).then(
      (d) => {
        if (ac.signal.aborted) return
        setDirs(d.dirs)
        const start = lastPaths.get(conn.id) ?? d.dirs[0]
        if (start) void open(start, ac.signal)
      },
      (e) => {
        if (ac.signal.aborted) return
        setDiagError(errorText(e))
        const start = lastPaths.get(conn.id)
        if (start) void open(start, ac.signal)
      },
    )
    return () => ac.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn.id, conn.host, conn.port, conn.user, conn.transport])

  const rows = useMemo(() => {
    const f = filter.trim().toLowerCase()
    const list = (listing?.entries ?? []).filter((e) => !f || e.name.toLowerCase().includes(f))
    const { key, dir } = sort
    return list.sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1
      const va = a[key]
      const vb = b[key]
      if (va === vb) return a.name.localeCompare(b.name)
      return (typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb))) * dir
    })
  }, [listing, filter, sort])

  const files = rows.filter((e) => !e.dir)
  const chosen = files.filter((e) => selected.has(e.path))
  const toggle = (p: string) =>
    setSelected((s) => {
      const n = new Set(s)
      if (n.has(p)) n.delete(p)
      else n.add(p)
      return n
    })
  const sortBy = (key: SortKey) => setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === 'name' ? 1 : -1 }))
  const arrow = (key: SortKey) => (sort.key === key ? (sort.dir === 1 ? ' ↑' : ' ↓') : '')
  const total = listing ? listing.entries.filter((e) => !e.dir).length : 0

  // What the trace files hold, read for the rows in view and the ticked ones (not the thousands a directory can have)
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const [queue, setQueue] = useState<PeekQueue | null>(null)
  const runRef = useRef(run)
  runRef.current = run
  useEffect(() => {
    if (!peeks) return
    const q = new PeekQueue((paths, signal) => runRef.current(conn.id, (cl) => remoteApi.peek(cl, conn.id, paths, signal)).then((r) => r.files), redraw)
    setQueue(q)
    return () => {
      q.dispose()
      setQueue(null)
    }
  }, [peeks, conn.id])
  const wrapRef = useRef<HTMLDivElement>(null)
  const inView = useRef(new Set<string>())
  const wantNow = useRef(() => {})
  wantNow.current = () => queue?.want(wantedPaths(rows, inView.current, selected))
  // the rows in view, once they have stayed so a moment (scrolling past a row does not read it)
  useEffect(() => {
    const wrap = wrapRef.current
    if (!queue || !wrap || typeof IntersectionObserver === 'undefined') return
    const view = inView.current
    view.clear()
    let timer: ReturnType<typeof setTimeout> | undefined
    const settle = () => {
      clearTimeout(timer)
      timer = setTimeout(() => wantNow.current(), PEEK_SETTLE_MS)
    }
    const io = new IntersectionObserver(
      (seen) => {
        for (const en of seen) {
          const p = (en.target as HTMLElement).dataset.path
          if (p === undefined) continue
          if (en.isIntersecting) view.add(p)
          else view.delete(p)
        }
        settle()
      },
      { root: wrap, rootMargin: '60px 0px' },
    )
    wrap.querySelectorAll<HTMLElement>('tr[data-peek]').forEach((tr) => io.observe(tr))
    settle()
    return () => {
      clearTimeout(timer)
      io.disconnect()
    }
  }, [queue, rows])
  // another directory: what was being read is not wanted any more
  useEffect(() => queue?.want([]), [queue, listing])
  // a file ticked is read even when it is scrolled out of view
  useEffect(() => wantNow.current(), [queue, selected])
  const cols = peeks ? 8 : 5

  // Enter on the list opens what is ticked; in a text field it is that field's (Go, the filter), on a button the button's
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || !onEnter || e.defaultPrevented || e.nativeEvent.isComposing) return
    const t = e.target as HTMLElement
    if (t.closest('button, a, select, textarea') || (t instanceof HTMLInputElement && t.type !== 'checkbox')) return
    if (!chosen.length) return
    e.preventDefault()
    onEnter(chosen)
  }

  const allChecked = files.length > 0 && files.every((e) => selected.has(e.path))
  return (
    <section className="rb" onKeyDown={onKeyDown}>
      <div className="rb-quick">
        <span className="muted">Trace directories:</span>
        {dirs === null && !diagError && <span className="muted">looking…</span>}
        {dirs?.length === 0 && <span className="muted">none found (no oratab, no ORACLE_BASE); type a path</span>}
        {diagError && <span className="err">{diagError}</span>}
        {dirs?.map((d) => (
          <button key={d} className="chip mono" aria-pressed={d === path} onClick={() => void open(d)} title={d}>
            {d.replace(/^.*\/diag\/rdbms\//, '…/')}
          </button>
        ))}
      </div>

      <form
        className="rb-path"
        onSubmit={(e) => {
          e.preventDefault()
          void open(typed.trim())
        }}
      >
        <button type="button" onClick={() => void open(parentOf(path))} disabled={!path || path === '/'} title="Parent directory">
          ↑
        </button>
        <nav className="crumbs mono" aria-label="Path">
          {crumbs(path).map(([label, p], i, all) => (
            <span key={p}>
              {i > 0 && all[i - 1][0] !== '/' && <span className="sep">/</span>}
              <button type="button" className="link" onClick={() => void open(p)} disabled={i === all.length - 1}>
                {label}
              </button>
            </span>
          ))}
        </nav>
        <input type="text" className="mono grow" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="/u01/app/oracle/diag/rdbms/…/trace" aria-label="Remote path" spellCheck={false} />
        <button type="submit">Go</button>
        <input
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            // Esc clears the filter first; the picker's Esc (leave) comes only when there is nothing to clear
            if (e.key === 'Escape' && filter) {
              e.preventDefault()
              setFilter('')
            }
          }}
          placeholder="filter"
          aria-label="Filter by name"
          className="rb-filter"
        />
      </form>

      {error && <p className="err" role="alert">{error}</p>}
      {queue?.stopped && (
        <p className="err" role="status">
          Stopped reading the files: {queue.stopped}.{' '}
          <button type="button" className="link" onClick={() => queue.retry()}>Try again</button>
        </p>
      )}

      <div className="rb-table-wrap" aria-busy={loading} ref={wrapRef}>
        <table className={'rb-table' + (peeks ? ' peeks' : '')}>
          {peeks && (
            <colgroup>
              <col className="c-cb" />
              <col className="c-name" />
              <col className="c-from" />
              <col className="c-to" />
              <col className="c-span" />
              <col className="c-sess" />
              <col className="c-size" />
              <col className="c-mod" />
            </colgroup>
          )}
          <thead>
            <tr>
              <th className="cb">
                <input type="checkbox" checked={allChecked} onChange={() => setSelected(allChecked ? new Set() : new Set(files.map((e) => e.path)))} aria-label="Select all files" />
              </th>
              <th aria-sort={sort.key === 'name' ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined} onClick={() => sortBy('name')}>Name{arrow('name')}</th>
              {peeks && (
                <>
                  <th title="First timestamp in the file, read from its start">From</th>
                  <th title="Last timestamp in the file, read from its end">To</th>
                  <th className="num" title="Time between the two">Traced</th>
                  <th title="The sessions at the start of the file">Sessions</th>
                </>
              )}
              <th className="num" onClick={() => sortBy('size')}>Size{arrow('size')}</th>
              <th onClick={() => sortBy('modTime')}>Modified{arrow('modTime')}</th>
              {!peeks && <th className="mono">Mode</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((e) => {
              const reads = !!queue && peekable(e)
              const pk = reads ? queue.peekOf(e) : null
              return (
              <tr
                key={e.path}
                data-peek={reads ? '' : undefined}
                data-path={reads ? e.path : undefined}
                className={[e.dir ? 'dir' : '', isTrace(e) ? 'trc' : '', selected.has(e.path) ? 'sel' : ''].join(' ')}
                onClick={() => (e.dir ? void open(e.path) : toggle(e.path))}
                onDoubleClick={() => {
                  if (e.dir) return
                  if (onActivate) onActivate(e)
                  else if (isTrace(e)) setSelected(new Set([e.path]))
                }}
              >
                <td className="cb" onClick={(ev) => ev.stopPropagation()}>
                  {!e.dir && <input type="checkbox" checked={selected.has(e.path)} onChange={() => toggle(e.path)} aria-label={`Select ${e.name}`} />}
                </td>
                {/* the columns of what the files hold leave no room for the mode: it is in the tooltip of the name */}
                <td className="name" title={peeks ? `${e.path}\n${e.mode}` : undefined}>
                  <span className="ico" aria-hidden>{e.dir ? '▸' : e.link ? '↪' : ''}</span>
                  {/* a folder is a button so that the keyboard reaches it; the click of the row does the same for the mouse */}
                  {e.dir ? <button type="button" className="link" onClick={(ev) => { ev.stopPropagation(); void open(e.path) }}>{e.name}/</button> : e.name}
                  {/* a compressed file is copied whole and the copy opened (it is not read on the host): the tag says so before it is chosen */}
                  {!e.dir && compressedKind(e.name) && <span className="fp-tag rb-gz" title={COMPRESSED_TITLE}>{compressedKind(e.name)}</span>}
                  {/* the line is always there for a trace file, so that a row does not grow when what it holds is read */}
                  {reads && <span className="fp-sub rb-sub muted"><PeekSub p={pk} /></span>}
                </td>
                {peeks && (pk && !pk.error ? (
                  <>
                    <td className="mono" title={pk.partial ? partialTitle(pk) : pk.start}>{fmtStamp(pk.start) || '–'}</td>
                    <td className="mono" title={pk.partial ? partialTitle(pk) : pk.end}>{fmtEnd(pk.start, pk.end) || '–'}</td>
                    <td className="num" title={pk.partial ? partialTitle(pk) : undefined}>{fmtSpan(pk.elapsedUs)}</td>
                    <td className="fp-sessions" title={(pk.partial ? partialTitle(pk) + '\n\n' : '') + sessionsTitle(pk)}>{peekSessions(pk)}</td>
                  </>
                ) : (
                  <td colSpan={4} className="muted rb-reading">{reads && !pk && queue.reading(e.path) ? 'reading…' : ''}</td>
                ))}
                <td className="num">{e.dir ? '' : fmtBytes(e.size)}</td>
                <td>{fmtTime(e.modTime)}</td>
                {!peeks && <td className="mono muted">{e.mode}</td>}
              </tr>
              )
            })}
            {!loading && listing && rows.length === 0 && (
              <tr>
                <td colSpan={cols} className="muted empty-row">{filter ? 'Nothing matches the filter' : 'Empty directory'}</td>
              </tr>
            )}
            {loading && !listing && (
              <tr>
                <td colSpan={cols} className="muted empty-row">Listing…</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {footer({ chosen, shown: files.length, total, clear: () => setSelected(new Set()) })}
    </section>
  )
}
