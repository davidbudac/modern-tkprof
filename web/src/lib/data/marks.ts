// Statement marks: a statement the user pinned (it stays at the top of the Statements list and of the Trace view's picker) and/or gave a colour (its lines
// are tinted in it in the Trace view, a swatch goes with its sql_id). Kept by `StmtRef` (sql_id and a hash of the text), like the statement notes, so a mark
// survives a re-parse and a reopened cached trace; the store holds them (`State.marks`), a shell persists them (the desktop per content identity, the CLI's
// page in localStorage per trace path).
import type { TraceDoc } from './doc'
import type { ID } from './types'
import { resolveStmt, type StmtRef } from './annotations'

/** The mark colours: six hues apart from the role palette (`--c-*`, which the Trace view's own highlights use) and from each other, in both themes (tokens.css `--mk-*`). */
export const MARK_COLORS = ['cyan', 'magenta', 'lime', 'brown', 'navy', 'maroon'] as const
export type MarkColor = (typeof MARK_COLORS)[number]

export const markColorLabel: Record<MarkColor, string> = { cyan: 'Cyan', magenta: 'Magenta', lime: 'Lime', brown: 'Brown', navy: 'Navy', maroon: 'Maroon' }

/** The CSS token of a mark colour (`--mk-cyan`). */
export const markToken = (c: MarkColor) => `--mk-${c}` as const
/** A mark colour as a CSS colour. */
export const markCss = (c: MarkColor) => `var(--mk-${c})`

export const isMarkColor = (x: unknown): x is MarkColor => typeof x === 'string' && (MARK_COLORS as readonly string[]).includes(x)

/** A statement's mark: pinned, coloured or both (a mark with neither is not kept). `updated`: ms since the epoch (merges keep the newer). */
export interface StmtMark { stmt: StmtRef; color?: MarkColor; pinned?: boolean; updated: number }

/** One key per statement (sql_id and text hash). */
export const markKey = (r: StmtRef) => `${r.sqlId}:${r.hash}`

export const markOf = (list: readonly StmtMark[], r: StmtRef): StmtMark | undefined => {
  const k = markKey(r)
  return list.find((m) => markKey(m.stmt) === k)
}

/**
 * The colour a statement pinned now takes when it has none: the first one no mark uses; once all are used, the one the fewest marks use (the first on a tie).
 * So the pinned statements come out in different colours without a pick.
 */
export function nextColor(list: readonly StmtMark[]): MarkColor {
  const n = new Map<MarkColor, number>(MARK_COLORS.map((c) => [c, 0]))
  for (const m of list) if (m.color) n.set(m.color, n.get(m.color)! + 1)
  let best: MarkColor = MARK_COLORS[0]
  for (const c of MARK_COLORS) if (n.get(c)! < n.get(best)!) best = c
  return best
}

/** The colour after `c` in the palette, then none, then the first again (`dir` -1: backwards). */
export function cycleColor(c: MarkColor | undefined, dir: 1 | -1 = 1): MarkColor | undefined {
  const i = c ? MARK_COLORS.indexOf(c) : dir === 1 ? -1 : MARK_COLORS.length
  const j = i + dir
  return j < 0 || j >= MARK_COLORS.length ? undefined : MARK_COLORS[j]
}

/** `list` with `r`'s mark changed by `patch` (`color: undefined` takes the colour away); a mark left with neither a pin nor a colour goes. */
export function patchMark(list: readonly StmtMark[], r: StmtRef, patch: { color?: MarkColor | undefined; pinned?: boolean }, now = Date.now()): StmtMark[] {
  const k = markKey(r)
  const i = list.findIndex((m) => markKey(m.stmt) === k)
  const old = i >= 0 ? list[i] : undefined
  const next: StmtMark = { stmt: old?.stmt ?? { sqlId: r.sqlId, hash: r.hash }, updated: Math.max(now, (old?.updated ?? 0) + 1) }
  const color = 'color' in patch ? patch.color : old?.color
  const pinned = 'pinned' in patch ? patch.pinned : old?.pinned
  if (color) next.color = color
  if (pinned) next.pinned = true
  const out = list.slice()
  if (!next.color && !next.pinned) { if (i >= 0) out.splice(i, 1); return out }
  if (i >= 0) out[i] = next; else out.push(next)
  return out
}

/** Pins `r` (`on`), or unpins it; a statement pinned without a colour takes `nextColor` (unpinning keeps the colour: it is taken away on its own). */
export function pinMark(list: readonly StmtMark[], r: StmtRef, on: boolean, now = Date.now()): StmtMark[] {
  const old = markOf(list, r)
  if (!on) return patchMark(list, r, { pinned: false }, now)
  return patchMark(list, r, old?.color ? { pinned: true } : { pinned: true, color: nextColor(list) }, now)
}

/** What the views read: each mark resolved to a statement of the document. */
export interface DocMarks {
  /** by statement id */
  byId: ReadonlyMap<ID, StmtMark>
  /** the pinned statements' ids, in the order they were pinned (the list's order) */
  pinned: ReadonlySet<ID>
  /** the coloured statements' colours, by id */
  colors: ReadonlyMap<ID, MarkColor>
}

export const NO_MARKS: DocMarks = { byId: new Map(), pinned: new Set(), colors: new Map() }

const resolved = new WeakMap<TraceDoc, WeakMap<readonly StmtMark[], DocMarks>>()

/** The marks of `list` that name a statement of `doc` (same sql_id and text; else the only statement with that sql_id). Memoised per document and list. */
export function docMarks(doc: Pick<TraceDoc, 'statements'>, list: readonly StmtMark[]): DocMarks {
  if (list.length === 0) return NO_MARKS
  let byDoc = resolved.get(doc as TraceDoc)
  if (!byDoc) resolved.set(doc as TraceDoc, (byDoc = new WeakMap()))
  let r = byDoc.get(list)
  if (!r) {
    const byId = new Map<ID, StmtMark>(), pinned = new Set<ID>(), colors = new Map<ID, MarkColor>()
    for (const m of list) {
      const id = resolveStmt(doc, m.stmt)
      if (id === null || byId.has(id)) continue
      byId.set(id, m)
      if (m.pinned) pinned.add(id)
      if (m.color) colors.set(id, m.color)
    }
    byDoc.set(list, (r = { byId, pinned, colors }))
  }
  return r
}

/** `rows` with the pinned ones first, each group in its own order (a sort within the groups is the caller's). Returns `rows` itself when none is pinned. */
export function pinnedFirst<T>(rows: readonly T[], isPinned: (row: T) => boolean): readonly T[] {
  let any = false
  for (const r of rows) if (isPinned(r)) { any = true; break }
  if (!any) return rows
  const top: T[] = [], rest: T[] = []
  for (const r of rows) (isPinned(r) ? top : rest).push(r)
  return top.concat(rest)
}

/** Merge (an import, two tabs of a trace): by statement, the newer mark wins. */
export function mergeMarks(cur: readonly StmtMark[], incoming: readonly StmtMark[]): StmtMark[] {
  const m = new Map(cur.map((x) => [markKey(x.stmt), x]))
  for (const x of incoming) {
    const k = markKey(x.stmt), old = m.get(k)
    if (!old || x.updated > old.updated) m.set(k, x)
  }
  return [...m.values()]
}

/** A mark read from a file or a store: the known fields only, or null when it is not one (an unknown colour is dropped, a mark left with nothing is not one). */
export function cleanMark(x: unknown): StmtMark | null {
  if (!x || typeof x !== 'object') return null
  const m = x as Partial<StmtMark>
  const s = m.stmt as Partial<StmtRef> | undefined
  if (!s || typeof s !== 'object' || typeof s.sqlId !== 'string' || typeof s.hash !== 'string' || !s.hash) return null
  const updated = typeof m.updated === 'number' && Number.isFinite(m.updated) && m.updated >= 0 ? m.updated : 0
  const out: StmtMark = { stmt: { sqlId: s.sqlId, hash: s.hash }, updated }
  if (isMarkColor(m.color)) out.color = m.color
  if (m.pinned === true) out.pinned = true
  return out.color || out.pinned ? out : null
}

/** The marks of an untrusted list (a file, a store): the valid ones, one per statement (the newer), and how many were not. */
export function cleanMarks(x: unknown): { marks: StmtMark[]; skipped: number } {
  if (!Array.isArray(x)) return { marks: [], skipped: 0 }
  const ok: StmtMark[] = []
  let skipped = 0
  for (const e of x) { const m = cleanMark(e); if (m) ok.push(m); else skipped++ }
  return { marks: mergeMarks([], ok), skipped }
}
