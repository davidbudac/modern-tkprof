// The folder picker's pure parts (DESIGN § Opening a folder): the rows of the listed trace files with
// what the engine's peek found, their order and filter, the batches the peeks go out in, and the
// formatting of the traced time. `FolderPicker.tsx` draws them.

import type { ListedFile, TracePeek } from '../engine'
import { baseName } from './traceSet'
import { fileKindOf, isDumpFile, kindLabel } from './optTabs'

/** What a peek reports (the generated type: it carries the 10053 fields). */
export type Peek = TracePeek

/** A listed file and, once it is in, its peek. */
export interface PickRow {
  file: ListedFile
  name: string
  peek: Peek | null
}

export type PickSortKey = 'name' | 'size' | 'start' | 'end' | 'elapsed' | 'sessions'
export interface PickSort {
  key: PickSortKey
  dir: 1 | -1
}

/** Newest first: what an ADR trace folder is usually opened for. */
export const DEFAULT_SORT: PickSort = { key: 'start', dir: -1 }

export const toRows = (files: readonly ListedFile[], peeks: ReadonlyMap<string, Peek>): PickRow[] =>
  files.map((file) => ({ file, name: baseName(file.path), peek: peeks.get(file.path) ?? null }))

const ms = (iso: string | undefined) => (iso ? Date.parse(iso) : NaN)

/** The start of a row for sorting: the traced start once peeked, else the file's time. */
const startOf = (r: PickRow) => {
  const t = ms(r.peek?.start)
  return Number.isFinite(t) ? t : ms(r.file.modified)
}
const endOf = (r: PickRow) => {
  const t = ms(r.peek?.end)
  return Number.isFinite(t) ? t : ms(r.file.modified)
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/** The rows in the order of `s` (ties by name). */
export function sortRows(rows: readonly PickRow[], s: PickSort): PickRow[] {
  const key: Record<PickSortKey, (r: PickRow) => number> = {
    name: () => 0,
    size: (r) => r.file.size,
    start: startOf,
    end: endOf,
    elapsed: (r) => r.peek?.elapsedUs ?? -1,
    sessions: (r) => r.peek?.sessionCount ?? -1,
  }
  const k = key[s.key]
  return [...rows].sort((a, b) => {
    const d = s.key === 'name' ? collator.compare(a.name, b.name) : (k(a) || 0) - (k(b) || 0)
    return d !== 0 ? s.dir * d : collator.compare(a.name, b.name)
  })
}

/**
 * The peek found neither a SQL trace (10046), optimizer (10053) dumps nor diagnostic dumps in the file: a background process trace, say.
 * Never said of a partial peek (a remote file read at its start and end only): there an absent kind is "not seen", not "not there".
 */
export const noTrace = (p: Peek | null) => !!p && !p.error && !p.partial && !p.sqlTrace && fileKindOf(p) === ''

/** The peek found diagnostic dumps and no SQL trace or optimizer dump: a heap dump, an errorstack, a process or system state, ... (the dump reader reads it). */
export const dumpOnly = (p: Peek | null) => !!p && !p.error && isDumpFile(p)

/**
 * Which files the picker lists: the SQL and optimizer traces (the default: a trace folder holds mostly other files), those and the files of diagnostic
 * dumps (`dumps`), or every file (`all`).
 */
export type PickFilter = 'sql' | 'dumps' | 'all'

export const FILTER_LABEL: Record<PickFilter, string> = { sql: 'SQL and optimizer traces', dumps: 'Also dump files', all: 'All files' }

/** Whether the filter hides the file: `sql` hides the dump files and the files with neither; `dumps` those with neither; `all` none. A file not peeked yet, or one that failed, stays. */
const hides = (f: PickFilter, p: Peek | null) => (f === 'sql' && (noTrace(p) || dumpOnly(p))) || (f === 'dumps' && noTrace(p))

/**
 * The rows the filter keeps: every word of `text` in the file name, a session id, module, action,
 * client id, service, the instance or the kind (`10053`, `dump`); `filter` as `PickFilter` (a boolean is the old checkbox: true is `sql`, false `all`).
 */
export function filterRows(rows: readonly PickRow[], text: string, filter: PickFilter | boolean): PickRow[] {
  const f: PickFilter = filter === true ? 'sql' : filter === false ? 'all' : filter
  const words = text.toLowerCase().split(/\s+/).filter(Boolean)
  return rows.filter((r) => {
    if (hides(f, r.peek)) return false
    if (!words.length) return true
    const hay = [r.name, r.peek?.instance, kindLabel(r.peek), ...(r.peek?.sessions ?? []).flatMap((s) => [s.id, s.module, s.action, s.client, s.service])]
      .filter(Boolean)
      .join('\n')
      .toLowerCase()
    return words.every((w) => hay.includes(w))
  })
}

/** How many files the peek found no SQL trace (and no optimizer or diagnostic dump) in. */
export const notSQL = (rows: readonly PickRow[]) => rows.filter((r) => noTrace(r.peek)).length

/** What a filter leaves out: the dump files and the files with nothing the app reads. */
export function hiddenCounts(rows: readonly PickRow[], filter: PickFilter): { dumps: number; other: number } {
  return {
    dumps: filter === 'sql' ? rows.filter((r) => dumpOnly(r.peek)).length : 0,
    other: filter === 'all' ? 0 : notSQL(rows),
  }
}

/** "2 dump files and 3 without SQL trace hidden" (empty when nothing is hidden). */
export function hiddenText(h: { dumps: number; other: number }): string {
  const parts = [h.dumps > 0 && `${h.dumps} dump ${h.dumps === 1 ? 'file' : 'files'}`, h.other > 0 && `${h.other} without SQL trace`].filter(Boolean)
  return parts.length ? `${parts.join(' and ')} hidden` : ''
}

/**
 * The peek requests for `files` in this order: several small files per request (up to `maxFiles`,
 * or until they add up to `maxBytes`), a big file alone, so the table fills in steadily.
 */
export function peekBatches(files: readonly ListedFile[], maxFiles = 16, maxBytes = 128 << 20): string[][] {
  const out: string[][] = []
  let cur: string[] = []
  let bytes = 0
  for (const f of files) {
    if (cur.length && (cur.length >= maxFiles || bytes + f.size > maxBytes)) {
      out.push(cur)
      cur = []
      bytes = 0
    }
    cur.push(f.path)
    bytes += f.size
  }
  if (cur.length) out.push(cur)
  return out
}

/** "2026-10-22 11:35:29" in the trace's own zone (the text of the ISO time, not the viewer's clock). */
export function fmtStamp(iso: string | undefined): string {
  if (!iso) return ''
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/.exec(iso)
  return m ? `${m[1]} ${m[2]}` : iso
}

/** The end beside its start: the time alone on the same day. */
export function fmtEnd(start: string | undefined, end: string | undefined): string {
  const s = fmtStamp(start), e = fmtStamp(end)
  return s && e && s.slice(0, 10) === e.slice(0, 10) ? e.slice(11) : e
}

/** "0.84 s", "6.5 s", "15 min 37 s", "3 h 5 min", "47 d 6 h" for a span in µs. */
export function fmtSpan(us: number): string {
  if (!(us > 0)) return '–'
  const s = us / 1e6
  if (s < 10) return `${s.toFixed(s < 1 ? 2 : 1)} s`
  if (s < 60) return `${Math.round(s)} s`
  if (s < 3600) return `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`
  return `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h`
}

/** The sessions of a peek in one line: "51.14688 mtk_io_waits", "3 sessions: 51.1, 52.7, 60.2", "–". */
export function sessionsText(p: TracePeek): string {
  const ss = p.sessions
  if (!p.sessionCount) return '–'
  if (p.sessionCount === 1) return [ss[0].id, ss[0].module].filter(Boolean).join(' ')
  const ids = ss.slice(0, 3).map((s) => s.id).join(', ')
  return `${p.sessionCount} sessions: ${ids}${p.sessionCount > 3 ? ', …' : ''}`
}

/** What a partial peek (a large file on an ssh host, read at its start and end only) leaves open, for its tag and the tooltip of its cells. */
export const PARTIAL_TITLE =
  'Read from the start and the end of the file only (it is large): the sessions and dumps in between are not counted, and the end time may be missing'

/** What the peek of a gzipped trace (read from the first bytes of the compressed file) leaves open. */
export const PARTIAL_GZ_TITLE =
  'Read from the start of the compressed file only: the end time, and the sessions and dumps after the start, are not known until it is opened'

/** The tooltip of a partial peek's cells: what that peek leaves open. */
export const partialTitle = (p: TracePeek): string => (p.compressed ? PARTIAL_GZ_TITLE : PARTIAL_TITLE)

/** `sessionsText` of a partial peek: it has only the sessions at the start of the file, so a count is "at least" and the list may go on. */
export function peekSessions(p: TracePeek): string {
  const t = sessionsText(p)
  if (!p.partial || t === '–') return t
  return p.sessionCount > 1 ? `≥${t}` : `${t} …`
}

/** Every session of a peek, one per line, for a tooltip. */
export function sessionsTitle(p: TracePeek): string {
  const lines = p.sessions.map((s) => [s.id, s.module && `module ${s.module}`, s.action && `action ${s.action}`, s.client && `client ${s.client}`, s.service && `service ${s.service}`].filter(Boolean).join(' · '))
  if (p.sessionCount > p.sessions.length) lines.push(`… and ${p.sessionCount - p.sessions.length} more`)
  return lines.join('\n')
}

/** What a selection adds up to: files, bytes, the earliest start and latest end of those peeked. */
export function selectionSummary(rows: readonly PickRow[]): { files: number; bytes: number; start?: string; end?: string } {
  let bytes = 0
  let start: string | undefined, end: string | undefined
  for (const r of rows) {
    bytes += r.file.size
    const s = r.peek?.start, e = r.peek?.end
    if (s && (!start || ms(s) < ms(start))) start = s
    if (e && (!end || ms(e) > ms(end))) end = e
  }
  return { files: rows.length, bytes, start, end }
}
