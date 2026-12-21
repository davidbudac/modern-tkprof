// What the view of a parallel execution trace works out from its reading (views/diag/readings/px.tsx): the sentence of the outcome and the shares of a DFO.
import type { PXOutcome, PXRun, PXWork } from './diagreadings'

export const OUTCOME_WORD: Record<PXOutcome, string> = { parallel: 'as requested', downgraded: 'downgraded', serial: 'ran serially', refused: 'refused' }

/** The outcome in one sentence, '' when the trace does not say (a server's file, a file that stops early). */
export function outcomeText(r: PXRun): string {
  const sets = r.sets && r.sets > 1 ? ` in each of ${r.sets} server sets` : ''
  switch (r.outcome) {
    case 'parallel': return `Ran with the degree requested: ${r.dop}${sets}.`
    case 'downgraded': return `Downgraded: ${r.requested} requested, ran with ${r.dop}${sets}.`
    case 'serial': return r.requested !== undefined ? `Downgraded to serial: ${r.requested} requested, no server obtained.` : 'Ran serially: no server obtained.'
    case 'refused': return `Refused: ${r.requested} requested, fewer servers free than parallel_min_percent asks for. The statement fails with ORA-12827.`
    default: return ''
  }
}

export interface ShareRow {
  /** the share of the DFO's blocks, 0 to 1 */
  part: number
  /** the bar's length: against the largest share, 0 to 1 */
  frac: number
}

/** Each server's part of the blocks a DFO scanned (of its granules when the trace gives no block counts), in the order of `w.shares`. */
export function shareRows(w: PXWork): ShareRow[] {
  const of = w.shares.map((s) => (w.blocks > 0 ? s.blocks : s.granules))
  const sum = of.reduce((a, b) => a + b, 0)
  const max = Math.max(1, ...of)
  return of.map((n) => ({ part: sum > 0 ? n / sum : 0, frac: n / max }))
}

/** What the largest share is of an even one ("1.23 times an even share"), or undefined for a DFO with one server or no scan. */
export function unevenness(w: PXWork): number | undefined {
  const rows = shareRows(w)
  if (rows.length < 2 || w.granules === 0) return undefined
  return Math.max(...rows.map((r) => r.part)) * rows.length
}
