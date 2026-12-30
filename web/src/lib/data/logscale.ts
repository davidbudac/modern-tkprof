// A logarithmic duration axis, ten bins to the decade: the bins of a histogram, the ticks and the place of a value.
// Durations are µs. The axis does not go under 1 µs: a shorter value is in bin 0 and is drawn at the start.
import { fmtDur } from './format'

/** A tick of a log axis: `major` on a power of ten. */
export interface LogTick { us: number; label: string; major: boolean }

/** 10^d for a whole d ≥ 0, by multiplication: exact up to 10^22. */
function pow10(d: number): number {
  let p = 1
  for (let i = 0; i < d; i++) p *= 10
  return p
}

/** The decade of a value ≥ 1: the largest d with 10^d ≤ us, found by comparison, so it does not rest on how log10 rounds. */
function decade(us: number): number {
  let d = 0, p = 1
  while (us >= p * 10 && p < 1e300) { p *= 10; d++ }
  return d
}

/**
 * The bin of a duration: floor(10 · log10(us)), 0 for a value under 1 µs. A power of ten always starts its bin (1,000 µs is bin 30).
 * A whole value so near a bin edge that the rounding of log10 would decide (251,188,643,150,958 µs is the last of bin 143) is placed
 * by whole-number arithmetic, so the bin is the engine's for every whole duration (analyze.gapBin).
 */
export function logBin(us: number): number {
  if (!(us >= 1)) return 0
  const d = decade(us)
  const t = 10 * Math.log10(us / pow10(d)), k = Math.min(9, Math.max(0, Math.floor(t)))
  if (Math.abs(t - Math.round(t)) < 1e-9 && Number.isSafeInteger(us)) {
    // bin b holds us when 10^b ≤ us^10: try the edge the value is near
    const edge = 10 * d + Math.round(t)
    return BigInt(us) ** 10n >= 10n ** BigInt(edge) ? edge : edge - 1
  }
  return 10 * d + k
}

/** The lower edge of a bin, 10^(bin / 10): a whole power of ten where the bin starts a decade. */
function edge(bin: number): number {
  const d = Math.floor(bin / 10), k = bin - 10 * d
  const p = d >= 0 ? pow10(d) : 1 / pow10(-d)
  return k === 0 ? p : p * 10 ** (k / 10)
}

/** The durations of a bin: `fromUs` ≤ us < `toUs`. Bin 0 also holds what is under 1 µs. */
export function binRange(bin: number): [fromUs: number, toUs: number] {
  return [edge(bin), edge(bin + 1)]
}

/** The ends of an axis as it is drawn: not under 1 µs, and not backwards. */
function ends(minUs: number, maxUs: number): [lo: number, hi: number] {
  const lo = minUs >= 1 ? minUs : 1
  return [lo, maxUs >= lo ? maxUs : lo]
}

/**
 * The ticks of an axis from `minUs` to `maxUs`: the powers of ten, with 2 and 5 times each when the axis shows under two decades.
 * An axis so short that this leaves fewer than two ticks gets every multiple (1 to 9), and if that is still none, its two ends.
 */
export function logTicks(minUs: number, maxUs: number): LogTick[] {
  const [lo, hi] = ends(minUs, maxUs)
  const at = (mults: readonly number[]): LogTick[] => {
    const out: LogTick[] = []
    for (let d = decade(lo), p = pow10(d); p <= hi; d++, p *= 10) {
      for (const m of mults) { const us = m * p; if (us >= lo && us <= hi) out.push(tick(us, m === 1)) }
    }
    return out
  }
  let out = at(Math.log10(hi / lo) < 2 ? [1, 2, 5] : [1])
  if (out.length < 2) out = at([1, 2, 3, 4, 5, 6, 7, 8, 9])
  if (!out.length) out = hi > lo ? [tick(lo, false), tick(hi, false)] : [tick(lo, false)]
  return out
}

/** A tick's label is a round value: "1 ms", not "1.00 ms". */
const tick = (us: number, major: boolean): LogTick => ({ us, label: fmtDur(us).replace(/\.0+(?= )/, ''), major })

/** The place of a duration on an axis `width` wide from `minUs` to `maxUs`: 0 to `width`, a value off the axis at its nearer end. */
export function logX(us: number, minUs: number, maxUs: number, width: number): number {
  const [lo, hi] = ends(minUs, maxUs)
  if (!(hi > lo) || !(us > lo)) return 0
  if (us >= hi) return width
  return (width * Math.log10(us / lo)) / Math.log10(hi / lo)
}
