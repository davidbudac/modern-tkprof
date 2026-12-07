// The rows of the experience strip: every experience in the first row where it starts at least `gapUs` after the row's last
// one ends (in start order), so experiences of concurrent sessions stack and those of one session line up.
import type { Experience } from './experiences'

export interface ExpRows {
  /** the experiences of each row, by start */
  rows: Experience[][]
}

export function packExperiences(list: readonly Experience[], gapUs: number): ExpRows {
  const sorted = [...list].sort((a, b) => a.startTim - b.startTim || a.id - b.id)
  const rows: Experience[][] = []
  const ends: number[] = []
  for (const e of sorted) {
    let r = 0
    while (r < rows.length && e.startTim < ends[r] + gapUs) r++
    if (r === rows.length) { rows.push([]); ends.push(-Infinity) }
    rows[r].push(e)
    ends[r] = Math.max(ends[r], e.endTim)
  }
  return { rows }
}

/** The experience of `row` drawn at `tim` (within `slackUs` of it: a block narrower than a pixel is drawn wider), else null. */
export function experienceAt(rows: ExpRows, row: number, tim: number, slackUs: number): Experience | null {
  const list = rows.rows[row]
  if (!list) return null
  let lo = 0, hi = list.length
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].endTim + slackUs >= tim) hi = mid; else lo = mid + 1 }
  let best: Experience | null = null
  for (let k = lo; k < list.length && list[k].startTim - slackUs <= tim; k++) {
    const e = list[k]
    const d = tim < e.startTim ? e.startTim - tim : tim > e.endTim ? tim - e.endTim : 0
    if (!best || d === 0) best = e
    if (d === 0) break
  }
  return best
}
