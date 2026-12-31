// Client gaps (the Sessions view's Client gaps figure): the pauses between database calls by length. The answer of /api/gaps and
// its twin over the document's fact columns, then what the figure draws from it: the spectrum per colouring, the modes, the gaps a
// think-time cut catches, and the layout. gapsOf is the twin of analyze.GapsOn (internal/analyze/gaps.go); the shared case
// web/src/lib/data/testdata/gaps-case.json keeps the two identical. (data/gaps.ts is the Lines view's and something else: the
// time between two trace lines.)
//
// A gap is a wait between calls of the Idle class (flags 1 and 2), in practice SQL*Net message from client. The call before a gap
// is the last depth-0 call of the gap's context on an earlier trace line: not the wait's own `call`, which is the next call on its
// cursor number.
import type { TraceDoc } from './doc'
import type { Scope } from '../state/store'
import { fmtDur } from './format'
import { binRange, logBin, logTicks, logX, type LogTick } from './logscale'
import { pxOut } from './response'
import { CallKind } from './types'

/** The gaps of one length bin after one kind of call. A gap with no earlier call has -1 in `kind`, `rowsBucket` and `stmt`. */
export interface GapCell {
  /** floor(10 · log10(µs)): `logBin` */
  bin: number
  /** of the call before: its kind (trace.CallKind), its rows as a bucket (`rowsBucketLabel`), its statement when it is one of `Gaps.stmts`, else -1 */
  kind: number
  rowsBucket: number
  stmt: number
  n: number
  us: number
  /** the shortest and the longest gap of the cell, µs */
  min: number
  max: number
}

export interface GapEvent { event: number; n: number; us: number }

/** One gap: its WAIT line and the call before it (`kind` -1, `stmt` -1, `r` 0, `prevLine` 0 when there is none). */
export interface GapRow {
  line: number
  ctx: number
  /** the end of the gap */
  tim: number
  ela: number
  event: number
  kind: number
  stmt: number
  r: number
  prevLine: number
}

export interface Gaps {
  /** gaps in scope, and their time */
  n: number
  us: number
  /** every gap counted: sparse, by bin, kind, rowsBucket, stmt */
  cells: GapCell[]
  /** the `GAP_STMTS` statements with the most gap time after their calls, most first */
  stmts: number[]
  /** the wait events of the gaps, most time first */
  events: GapEvent[]
  /** the longest gaps (of one bin when the request named one), longest first, then in trace order */
  top: GapRow[]
}

export const DEFAULT_GAP_ROWS = 500
export const MAX_GAP_ROWS = 5000
export const GAP_STMTS = 50

const GAP_FLAGS = 3 // between calls (1) and idle (2)

/** The bucket of a call's rows: 0 none, 1 one, 2 2 to 10, 3 11 to 100, 4 101 to 1,000, 5 more. */
export function rowsBucket(r: number): number {
  return r <= 0 ? 0 : r === 1 ? 1 : r <= 10 ? 2 : r <= 100 ? 3 : r <= 1000 ? 4 : 5
}

export const ROWS_BUCKET_LABELS = ['no rows', '1 row', '2 to 10 rows', '11 to 100 rows', '101 to 1,000 rows', 'over 1,000 rows'] as const

/**
 * The gaps of the scope's window and contexts (a gap is in the window when its [tim − ela, tim] overlaps it; the event filter and
 * the idle toggle do not apply), counted into cells, and the `top` longest: of every bin, or of `bin` only. The gaps of a PX slave
 * attached to a coordinator in scope are left out.
 */
export function gapsOf(doc: TraceDoc, scope: Pick<Scope, 'window' | 'contexts'>, top = DEFAULT_GAP_ROWS, bin = -1): Gaps {
  const out: Gaps = { n: 0, us: 0, cells: [], stmts: [], events: [], top: [] }
  const sel = scope.contexts
  if (!doc.hasFacts || (sel && sel.size === 0)) return out
  const w = doc.waits, c = doc.calls, win = scope.window
  const px = pxOut(doc, scope)
  // the gaps in trace order, and per context their places in that list
  const at: number[] = []
  const byCtx = new Map<number, number[]>()
  const events = new Map<number, GapEvent>()
  for (let i = 0; i < w.n; i++) {
    if ((w.flags[i] & GAP_FLAGS) !== GAP_FLAGS) continue
    const x = w.ctx[i]
    if (win && (w.tim[i] - w.ela[i] > win.endTim || w.tim[i] < win.startTim)) continue
    if ((sel && !sel.has(x)) || px(x)) continue
    const l = byCtx.get(x)
    if (l) l.push(at.length); else byCtx.set(x, [at.length])
    at.push(i)
    out.n++
    out.us += w.ela[i]
    const ev = events.get(w.event[i])
    if (ev) { ev.n++; ev.us += w.ela[i] } else events.set(w.event[i], { event: w.event[i], n: 1, us: w.ela[i] })
  }
  // each depth-0 call is the call before the gaps of its context it has not passed yet
  const prev = new Int32Array(at.length).fill(-1)
  const next = new Map<number, number>(), last = new Map<number, number>()
  let open = at.length
  for (let i = 0; i < c.n && open > 0; i++) {
    if (c.dep[i] !== 0) continue
    const x = c.ctx[i], l = byCtx.get(x)
    if (!l) continue
    let p = next.get(x) ?? 0
    const before = last.get(x) ?? -1
    for (; p < l.length && w.line[at[l[p]]] < c.line[i]; p++, open--) prev[l[p]] = before
    next.set(x, p)
    last.set(x, i)
  }
  for (const [x, l] of byCtx) for (let p = next.get(x) ?? 0; p < l.length; p++) prev[l[p]] = last.get(x) ?? -1

  let cells = new Map<string, GapCell>()
  const stmtUs = new Map<number, number>()
  at.forEach((i, k) => {
    const p = prev[k], ela = w.ela[i]
    const bin = logBin(ela), kind = p < 0 ? -1 : c.kind[p], bucket = p < 0 ? -1 : rowsBucket(c.r[p]), stmt = p < 0 ? -1 : c.stmt[p]
    const key = `${bin}|${kind}|${bucket}|${stmt}`
    let cell = cells.get(key)
    if (!cell) { cell = { bin, kind, rowsBucket: bucket, stmt, n: 0, us: 0, min: ela, max: ela }; cells.set(key, cell) }
    cell.n++
    cell.us += ela
    cell.min = Math.min(cell.min, ela)
    cell.max = Math.max(cell.max, ela)
    if (stmt >= 0) stmtUs.set(stmt, (stmtUs.get(stmt) ?? 0) + ela)
  })
  out.stmts = [...stmtUs.keys()].sort((a, b) => stmtUs.get(b)! - stmtUs.get(a)! || a - b)
  if (out.stmts.length > GAP_STMTS) { // the rest share statement -1, cell by cell
    out.stmts.length = GAP_STMTS
    const keep = new Set(out.stmts)
    const folded = new Map<string, GapCell>()
    for (const cell of cells.values()) {
      if (!keep.has(cell.stmt)) cell.stmt = -1
      const key = cellKey(cell), to = folded.get(key)
      if (!to) { folded.set(key, cell); continue }
      to.n += cell.n
      to.us += cell.us
      to.min = Math.min(to.min, cell.min)
      to.max = Math.max(to.max, cell.max)
    }
    cells = folded
  }
  out.cells = [...cells.values()].sort((a, b) => a.bin - b.bin || a.kind - b.kind || a.rowsBucket - b.rowsBucket || a.stmt - b.stmt)
  out.events = [...events.values()].sort((a, b) => b.us - a.us || a.event - b.event)
  const order: number[] = []
  for (let k = 0; k < at.length; k++) if (bin < 0 || logBin(w.ela[at[k]]) === bin) order.push(k)
  order.sort((a, b) => w.ela[at[b]] - w.ela[at[a]] || a - b)
  out.top = order.slice(0, top >= 1 ? Math.floor(top) : DEFAULT_GAP_ROWS).map((k): GapRow => {
    const i = at[k], p = prev[k]
    return { line: w.line[i], ctx: w.ctx[i], tim: w.tim[i], ela: w.ela[i], event: w.event[i], kind: p < 0 ? -1 : c.kind[p], stmt: p < 0 ? -1 : c.stmt[p], r: p < 0 ? 0 : c.r[p], prevLine: p < 0 ? 0 : c.line[p] }
  })
  return out
}

const cellKey = (c: GapCell) => `${c.bin}|${c.kind}|${c.rowsBucket}|${c.stmt}`

// ---- the spectrum ---------------------------------------------------------------

/** What a bar's parts are coloured by: the rows of the call before, its kind, or its statement. */
export type GapColour = 'rows' | 'kind' | 'stmt'

/** The part of the gaps with no earlier call (rows, kind), of a statement outside `Gaps.stmts`, and with no earlier call (statement). */
export const NO_CALL = -1
export const OTHER_STMT = -1
export const NO_CALL_STMT = -2

export interface SpectrumPart { key: number; n: number; us: number }
export interface SpectrumBin { bin: number; n: number; us: number; parts: SpectrumPart[] }
export interface Spectrum {
  /** every bin from `minBin` to `maxBin`, the empty ones too; the parts in the order of `keys` */
  bins: SpectrumBin[]
  minBin: number
  maxBin: number
  /** the keys of the colouring that have gaps, in stacking and legend order, with their totals */
  keys: SpectrumPart[]
}

const partKey = (c: GapCell, colour: GapColour): number =>
  colour === 'rows' ? (c.kind < 0 ? NO_CALL : c.rowsBucket) : colour === 'kind' ? c.kind : c.kind < 0 ? NO_CALL_STMT : c.stmt

/** The histogram over the gap length, each bin split by the colouring. No gaps: no bins, `maxBin` under `minBin`. */
export function spectrum(g: Pick<Gaps, 'cells' | 'stmts'>, colour: GapColour): Spectrum {
  if (!g.cells.length) return { bins: [], minBin: 0, maxBin: -1, keys: [] }
  // rows and kinds in their own order, statements by gap time; what has no call before (and the other statements) last
  const rank = new Map(g.stmts.map((s, k) => [s, k]))
  const order = (key: number) => (colour === 'stmt' ? rank.get(key) ?? (key === OTHER_STMT ? 1e9 : 2e9) : key < 0 ? 1e9 : key)
  const minBin = g.cells[0].bin, maxBin = g.cells[g.cells.length - 1].bin
  const bins: SpectrumBin[] = Array.from({ length: maxBin - minBin + 1 }, (_, k) => ({ bin: minBin + k, n: 0, us: 0, parts: [] }))
  const totals = new Map<number, SpectrumPart>()
  for (const c of g.cells) {
    const b = bins[c.bin - minBin], key = partKey(c, colour)
    b.n += c.n
    b.us += c.us
    const p = b.parts.find((x) => x.key === key)
    if (p) { p.n += c.n; p.us += c.us } else b.parts.push({ key, n: c.n, us: c.us })
    const t = totals.get(key)
    if (t) { t.n += c.n; t.us += c.us } else totals.set(key, { key, n: c.n, us: c.us })
  }
  for (const b of bins) b.parts.sort((x, y) => order(x.key) - order(y.key))
  return { bins, minBin, maxBin, keys: [...totals.values()].sort((x, y) => order(x.key) - order(y.key)) }
}

// ---- the modes ------------------------------------------------------------------

/** A group of neighbouring bins: its gaps, their time and share of all gap time, and the shortest and longest of them. */
export interface GapMode { fromBin: number; toBin: number; n: number; us: number; share: number; minUs: number; maxUs: number }

/**
 * The groups the gap lengths fall into, shortest first. The count per bin is smoothed 1-2-1 and cut at each valley that is under
 * half of the lower of the two peaks beside it. It labels the figure; nothing is decided by it.
 */
export function gapModes(g: Pick<Gaps, 'cells' | 'us'>): GapMode[] {
  if (!g.cells.length) return []
  const lo = g.cells[0].bin - 2, hi = g.cells[g.cells.length - 1].bin + 2
  const h = new Array<number>(hi - lo + 1).fill(0)
  for (const c of g.cells) h[c.bin - lo] += c.n
  const sm = h.map((v, k) => 0.25 * (h[k - 1] ?? 0) + 0.5 * v + 0.25 * (h[k + 1] ?? 0))
  const peaks: number[] = []
  for (let k = 1; k < sm.length - 1; k++) if (sm[k] > 0 && sm[k] >= sm[k - 1] && sm[k] > sm[k + 1]) peaks.push(k)
  const cuts: number[] = []
  if (peaks.length) {
    let a = peaks[0]
    for (const p of peaks.slice(1)) {
      let v = a
      for (let k = a; k <= p; k++) if (sm[k] < sm[v]) v = k
      if (sm[v] < 0.5 * Math.min(sm[a], sm[p])) { cuts.push(v + lo); a = p } else if (sm[p] > sm[a]) a = p
    }
  }
  const edges = [-Infinity, ...cuts, Infinity]
  const out: GapMode[] = []
  for (let k = 0; k + 1 < edges.length; k++) {
    const m: GapMode = { fromBin: Infinity, toBin: -Infinity, n: 0, us: 0, share: 0, minUs: Infinity, maxUs: -Infinity }
    for (const c of g.cells) {
      if (c.bin < edges[k] || c.bin >= edges[k + 1]) continue
      m.fromBin = Math.min(m.fromBin, c.bin)
      m.toBin = Math.max(m.toBin, c.bin)
      m.n += c.n
      m.us += c.us
      m.minUs = Math.min(m.minUs, c.min)
      m.maxUs = Math.max(m.maxUs, c.max)
    }
    if (m.n === 0) continue
    m.share = g.us > 0 ? m.us / g.us : 0
    out.push(m)
  }
  return out
}

/** What the gaps of some bins mostly follow: the commonest kind of call with its statement (-1: several, or outside `Gaps.stmts`; `kind` -1: no earlier call). */
export interface GapAfter { kind: number; stmt: number; n: number }

/** The commonest call before the gaps of bins `fromBin` to `toBin`: the kind, and its statement when one statement has the most of that kind. */
export function gapAfter(g: Pick<Gaps, 'cells'>, m: Pick<GapMode, 'fromBin' | 'toBin'>): GapAfter | null {
  const kinds = new Map<number, number>(), pairs = new Map<string, GapAfter>()
  for (const c of g.cells) {
    if (c.bin < m.fromBin || c.bin > m.toBin) continue
    kinds.set(c.kind, (kinds.get(c.kind) ?? 0) + c.n)
    const key = `${c.kind}|${c.stmt}`, p = pairs.get(key)
    if (p) p.n += c.n; else pairs.set(key, { kind: c.kind, stmt: c.stmt, n: c.n })
  }
  // the commonest kind first (ties: the lower kind), then its statement when one has more than half of that kind
  let kind = 0, ofKind = 0
  for (const [k, n] of kinds) if (n > ofKind || (n === ofKind && k < kind)) { kind = k; ofKind = n }
  if (ofKind === 0) return null
  let best: GapAfter | null = null
  for (const p of pairs.values()) if (p.kind === kind && (!best || p.n > best.n || (p.n === best.n && p.stmt < best.stmt))) best = p
  return best && best.stmt >= 0 && best.n * 2 > ofKind ? best : { kind, stmt: -1, n: ofKind }
}

/**
 * The medians of the gaps of bins `fromBin` to `toBin`: of their length, and of the rows of the call before (null when none has
 * one). They need the gaps themselves: null unless `top` holds every one of them (a trace with more gaps than rows listed has them
 * for its longest gaps only). The median of an even number is the mean of the two middle values.
 */
export function gapMedians(g: Pick<Gaps, 'top'>, m: Pick<GapMode, 'fromBin' | 'toBin' | 'n'>): { us: number; rows: number | null } | null {
  const rows = g.top.filter((r) => { const b = logBin(r.ela); return b >= m.fromBin && b <= m.toBin })
  if (rows.length !== m.n || !rows.length) return null
  const after = rows.filter((r) => r.kind >= 0)
  return { us: median(rows.map((r) => r.ela)), rows: after.length ? median(after.map((r) => r.r)) : null }
}

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b), n = s.length
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2
}

// ---- the think-time cut ---------------------------------------------------------

/** The gaps at or above a cut. `exact` is false when gaps that are not listed lie in a bin the cut falls into: those are split by where the cut lies between the shortest and longest they can be. */
export interface Caught { n: number; us: number; exact: boolean }

/**
 * The gaps of at least `thinkUs` (the think time that separates two user experiences) and their time. `g.top` must be of every bin.
 * The listed gaps are counted as they are; the gaps not listed are no longer than the shortest listed one, and per bin their number
 * and time are known (the cells less the listed gaps of the bin): all of them when the bin's shortest gap reaches the cut, none when
 * the longest they can be does not, the one gap of a bin by its length, otherwise an estimate (never more than the bin holds).
 */
export function caughtBy(g: Pick<Gaps, 'n' | 'cells' | 'top'>, thinkUs: number): Caught {
  const out: Caught = { n: 0, us: 0, exact: true }
  const listed = new Map<number, { n: number; us: number }>()
  for (const r of g.top) {
    if (r.ela >= thinkUs) { out.n++; out.us += r.ela }
    const b = logBin(r.ela), l = listed.get(b)
    if (l) { l.n++; l.us += r.ela } else listed.set(b, { n: 1, us: r.ela })
  }
  // the rows are the longest gaps: they hold every gap above their shortest
  const shortest = g.top.length ? g.top[g.top.length - 1].ela : Infinity
  if (g.top.length >= g.n || thinkUs > shortest) return out
  const bins = new Map<number, { n: number; us: number; min: number; max: number }>()
  for (const c of g.cells) {
    const b = bins.get(c.bin)
    if (b) { b.n += c.n; b.us += c.us; b.min = Math.min(b.min, c.min); b.max = Math.max(b.max, c.max) } else bins.set(c.bin, { n: c.n, us: c.us, min: c.min, max: c.max })
  }
  for (const [bin, b] of bins) {
    const l = listed.get(bin), n = b.n - (l?.n ?? 0), us = b.us - (l?.us ?? 0) // the gaps of the bin that are not listed
    if (n <= 0) continue
    const max = Math.min(b.max, shortest)
    if (max < thinkUs) continue
    if (b.min >= thinkUs) { out.n += n; out.us += us; continue }
    if (n === 1) { if (us >= thinkUs) { out.n++; out.us += us }; continue } // one gap: its length is the time left
    // on the log scale of the figure; linear where that has no meaning (a gap of 0 µs)
    const part = b.min >= 1 && max > b.min ? Math.log(max / thinkUs) / Math.log(max / b.min) : (max - thinkUs + 1) / (max - b.min + 1)
    const f = Math.min(1, Math.max(0, Number.isFinite(part) ? part : 0))
    out.n += Math.round(n * f)
    out.us += Math.round(us * f)
    out.exact = false
  }
  return out
}

/** A cut dragged to a place on the axis, as a round value: two significant digits, at least 1 µs. */
export function roundCut(us: number): number {
  if (!(us >= 1)) return 1
  const mag = 10 ** (Math.floor(Math.log10(us)) - 1)
  return Math.max(1, Math.round(Math.round(us / mag) * mag))
}

/** The round values a stepped cut takes in a decade: ten of them, about a tenth of a decade apart. */
const CUT_STEPS = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8]

/** The next round cut below or above `us` (ten a decade: 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8): a step down then up comes back. Never under 1 µs. */
export function stepCut(us: number, dir: -1 | 1): number {
  if (!(us >= 1)) return 1
  const d = Math.floor(Math.log10(us))
  const ladder = [d - 1, d, d + 1].flatMap((e) => CUT_STEPS.map((m) => Math.round(m * 10 ** e))).filter((v) => v >= 1)
  const to = dir > 0 ? ladder.find((v) => v > us) : ladder.filter((v) => v < us).pop()
  return to ?? us
}

/** A cut as a label: its duration without trailing zeros ("1 s", "1.2 s", "110 ms"). */
export function cutLabel(us: number): string {
  return fmtDur(us).replace(/(\.\d*?)0+(?= )/, '$1').replace(/\.(?= )/, '')
}

/** A share of the gap time as a label: one decimal, two under 0.1 % so that a small share does not read as none. */
export function shareLabel(share: number): string {
  const p = 100 * share
  return `${p.toFixed(p > 0 && p < 0.1 ? 2 : 1)} %`
}

// ---- layout ---------------------------------------------------------------------

/** The log axis of the figure: whole decades around the gaps and the cut. */
export interface GapAxis { minUs: number; maxUs: number; ticks: LogTick[] }

/** The axis from the decade of the shortest gap (or of the cut, when that is lower) to the end of the decade of the longest gap or the cut. */
export function gapAxis(sp: Pick<Spectrum, 'minBin' | 'maxBin'>, thinkUs: number): GapAxis {
  const cut = logBin(thinkUs), none = sp.maxBin < sp.minBin
  const lo = Math.floor(Math.min(none ? cut : sp.minBin, cut) / 10), hi = Math.floor(Math.max(none ? cut : sp.maxBin, cut) / 10) + 1
  const minUs = 10 ** lo, maxUs = 10 ** hi
  return { minUs, maxUs, ticks: logTicks(minUs, maxUs) }
}

/** The duration at `x` of an axis `width` wide: the inverse of `logX`, kept inside the axis. */
export function usAtX(x: number, axis: Pick<GapAxis, 'minUs' | 'maxUs'>, width: number): number {
  const t = width > 0 ? Math.min(1, Math.max(0, x / width)) : 0
  return axis.minUs * (axis.maxUs / axis.minUs) ** t
}

export interface GapBarSeg { key: number; y: number; h: number; n: number; us: number }
export interface GapBar { bin: number; x: number; w: number; y: number; h: number; n: number; us: number; segs: GapBarSeg[] }
export interface GapBars {
  bars: GapBar[]
  /** the value at the top of the plot, and the ticks of its scale (v = 0 first) */
  max: number
  ticks: { v: number; y: number }[]
}

/** The bars drawn at least this tall: a bin with one short gap must still show beside one that holds seconds. */
export const MIN_BAR = 2

/**
 * One bar per bin that has gaps, on a plot `width` by `height` (y down, the baseline at `height`): as tall as its time (`us`) or
 * its count (`n`) against a round maximum, its parts stacked from the baseline in the spectrum's order.
 */
export function gapBars(sp: Spectrum, axis: Pick<GapAxis, 'minUs' | 'maxUs'>, width: number, height: number, measure: 'us' | 'n', nTicks = 4): GapBars {
  let top = 0
  for (const b of sp.bins) top = Math.max(top, b[measure])
  const step = niceStep(top, nTicks)
  const max = Math.max(step, Math.ceil(top / step - 1e-9) * step)
  const ticks: { v: number; y: number }[] = []
  for (let v = 0; v <= max + step * 1e-9; v += step) ticks.push({ v, y: height - (v / max) * height })
  const bars: GapBar[] = []
  for (const b of sp.bins) {
    if (!b.n) continue
    const [from, to] = binRange(b.bin)
    const x0 = logX(from, axis.minUs, axis.maxUs, width), x1 = logX(to, axis.minUs, axis.maxUs, width)
    const h = Math.min(height, Math.max(MIN_BAR, (b[measure] / max) * height))
    const total = b[measure]
    let y = height
    const segs = b.parts.map((p): GapBarSeg => {
      const sh = total > 0 ? (p[measure] / total) * h : h / b.parts.length
      y -= sh
      return { key: p.key, y, h: sh, n: p.n, us: p.us }
    })
    bars.push({ bin: b.bin, x: x0, w: Math.max(1, x1 - x0 - 1), y: height - h, h, n: b.n, us: b.us, segs })
  }
  return { bars, max, ticks }
}

/** A round step (1, 2, 5 × 10^k, at least 1) that divides `top` into about `n` parts. */
function niceStep(top: number, n: number): number {
  if (!(top > 0)) return 1
  const raw = top / n, mag = 10 ** Math.floor(Math.log10(raw))
  for (const m of [1, 2, 5, 10]) if (m * mag >= raw) return Math.max(1, m * mag)
  return Math.max(1, 10 * mag)
}

/** A label wanted centred at `x`, `w` wide. */
export interface LabelBox { x: number; w: number }

/**
 * Where labels go that want to sit above their marks: each as near its `x` as the plot (0 to `width`) allows, in the first row
 * where it clears the one before it by `gap`. Row 0 is the nearest to the marks. Returns the left edge and the row per label.
 */
export function placeLabels(labels: readonly LabelBox[], width: number, gap = 12): { left: number; row: number }[] {
  const out: { left: number; row: number }[] = new Array(labels.length)
  const ends: number[] = [] // the right edge of the last label of each row
  const order = labels.map((_, k) => k).sort((a, b) => labels[a].x - labels[b].x || a - b)
  for (const k of order) {
    const { x, w } = labels[k]
    const left = Math.max(0, Math.min(width - w, x - w / 2))
    let row = ends.findIndex((end) => end + gap <= left)
    if (row < 0) row = ends.length
    ends[row] = left + w
    out[k] = { left, row }
  }
  return out
}

/** The name of a call kind as the trace writes it; "no earlier call" for -1. */
export function gapKindLabel(kind: number, names: readonly string[]): string {
  return kind < 0 ? 'no earlier call' : names[kind] ?? `kind ${kind}`
}

/** The call kinds a colouring by kind tells apart with a colour of their own; the others share one. */
export const GAP_KINDS = [CallKind.parse, CallKind.exec, CallKind.fetch, CallKind.close] as const

// ---- what the view decides, kept here to be tested -------------------------------

/** Wall clock minus tim for the gaps of a context: its file's own clock in a set of files (they can be on different clocks), the document's in a single file. 0: no stamp. */
export function gapClockOffsetUs(doc: Pick<TraceDoc, 'file' | 'wallOffsetUs' | 'fileOfCtx'>, ctx: number): number {
  const files = doc.file.files
  if (!files?.length) return doc.wallOffsetUs
  const clock = files[doc.fileOfCtx(ctx)]?.clock ?? 0
  for (const f of files) if ((f.clock ?? 0) === clock && f.firstWallUs > 0 && f.firstTim > 0) return f.firstWallUs - f.firstTim
  return 0
}

/** Under this many gaps the figure stays folded to its header line: a spectrum of a handful says little. */
export const FOLD_UNDER = 20

/** Whether the figure is shown: always from `FOLD_UNDER` gaps, under that when the reader asked (`shown`). */
export function gapsOpen(n: number, shown: boolean): boolean {
  return n >= FOLD_UNDER || shown
}

/** The shades a hue is drawn in when the bars are coloured by statement. */
export const STMT_SHADES = 4

/** The colour of the statement of rank `rank` (0: the most gap time) among `hues` hues: its hue and shade (0 the full colour), or null past the palette (drawn as the other statements, so that no two statements share a colour). */
export function stmtColour(rank: number, hues: number): { hue: number; shade: number } | null {
  if (!(rank >= 0) || rank >= hues * STMT_SHADES) return null
  return { hue: rank % hues, shade: Math.floor(rank / hues) }
}

/** The answer of a source to "the gaps of one bin", as `useSourceQuery` gives it. */
export interface BinAnswer { data?: Gaps | null; loading: boolean; stale: boolean; error?: string | null }

/**
 * The rows under the figure when a bin is picked: the source's answer for the bin, and until it is there (or when it failed) the
 * gaps of the bin among the longest of all. `state` says which, `n` how many gaps the bin holds by the histogram.
 */
export function binRows(g: Pick<Gaps, 'cells' | 'top'>, bin: number, asked: BinAnswer): { rows: GapRow[]; n: number; state: 'listed' | 'loading' | 'error' } {
  let n = 0
  for (const c of g.cells) if (c.bin === bin) n += c.n
  if (asked.data && !asked.stale && !asked.error) return { rows: asked.data.top, n, state: 'listed' }
  const rows = g.top.filter((r) => logBin(r.ela) === bin)
  if (asked.error) return { rows, n, state: 'error' }
  return { rows, n, state: rows.length >= n ? 'listed' : 'loading' } // every gap of the bin is among the longest: nothing to wait for
}
