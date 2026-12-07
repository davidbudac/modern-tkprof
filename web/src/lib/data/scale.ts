// Axis helpers shared by the Overview ledger and the lanes.

export interface Tick { us: number; label: string }

/** A "nice" step (1, 2, 5 × 10^k µs) giving 4–10 ticks over the span. */
export function niceStep(spanUs: number, target = 7): number {
  if (spanUs <= 0) return 1
  const raw = spanUs / target
  const mag = 10 ** Math.floor(Math.log10(raw))
  for (const m of [1, 2, 5, 10]) if (m * mag >= raw) return m * mag
  return 10 * mag
}

/** Short duration label for a tick of the given step: "1", "2.5", "500 ms", "1 min". */
export function tickLabel(us: number, stepUs: number): string {
  if (us === 0) return '0'
  if (stepUs >= 60e6) return `${(us / 60e6).toFixed(0)} min`
  if (stepUs >= 1e6) return (us / 1e6).toFixed(0)
  if (stepUs >= 100_000) return `${(us / 1e6).toFixed(1)}`
  if (stepUs >= 1000) return `${(us / 1000).toFixed(0)} ms`
  return `${us.toFixed(0)} µs`
}

/** Unit the tick labels are in, for the first tick ("0 s"). */
export function tickUnit(stepUs: number): string {
  if (stepUs >= 60e6) return 'min'
  if (stepUs >= 100_000) return 's'
  if (stepUs >= 1000) return 'ms'
  return 'µs'
}

export function ticks(spanUs: number, target = 7): { step: number; at: number[] } {
  const step = niceStep(spanUs, target)
  const at: number[] = []
  for (let t = 0; t < spanUs - step * 0.35; t += step) at.push(t)
  return { step, at }
}

/** A tick label on an axis: `at` is its place, 0 (start) to 1 (end). */
export interface AxisLabel { at: number; text: string }

/** Space kept between two labels of an axis, px. */
export const LABEL_GAP = 8

/**
 * The tick labels that fit beside the end label of an axis `width` px wide: the first label starts at its tick, the others are
 * centred on theirs, the end label ends at the axis end. A label that would come within `gap` px of the end label or of the label
 * kept before it is dropped. `measure` gives a label's width in px. Without a width (not measured yet) the ticks in the last 7 %
 * are dropped, as before.
 */
export function fitTicks<T extends AxisLabel>(labels: readonly T[], end: string, width: number, measure: (text: string) => number, gap = LABEL_GAP): T[] {
  if (!(width > 0)) return labels.filter((l, i) => i === 0 || l.at < 0.93)
  const endLeft = width - measure(end)
  const out: T[] = []
  let right = -Infinity
  labels.forEach((l, i) => {
    const w = measure(l.text)
    const left = i === 0 ? l.at * width : l.at * width - w / 2
    if (left < right + gap || left + w > endLeft - gap) return
    out.push(l)
    right = left + w
  })
  return out
}

/** The shortest stretch the zoomed lanes show, µs. */
export const MIN_ZOOM_US = 50

/**
 * The range the zoomed Overview lanes show: `zoom` (the top of the zoom stack) padded by 5 % of its length on each side, at
 * least `MIN_ZOOM_US` long (centred on the zoom), in whole µs, cut to the axis `full`. Null when there is no zoom or it misses the
 * axis (the selection changed): the lanes then show the whole axis.
 */
export function zoomedAxis(full: { base: number; span: number }, zoom: { startTim: number; endTim: number } | null | undefined): { base: number; span: number } | null {
  if (!zoom || full.span <= 0) return null
  const end = full.base + full.span
  if (zoom.endTim <= full.base || zoom.startTim >= end) return null
  const len = Math.max(0, zoom.endTim - zoom.startTim)
  let lo = zoom.startTim - 0.05 * len, hi = zoom.endTim + 0.05 * len
  if (hi - lo < MIN_ZOOM_US) { const mid = (zoom.startTim + zoom.endTim) / 2; lo = mid - MIN_ZOOM_US / 2; hi = mid + MIN_ZOOM_US / 2 }
  lo = Math.max(Math.floor(lo), full.base)
  hi = Math.min(Math.ceil(hi), end)
  return hi > lo ? { base: lo, span: hi - lo } : null
}

const words = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
export function numberWord(n: number): string { return words[n] ?? String(n) }
