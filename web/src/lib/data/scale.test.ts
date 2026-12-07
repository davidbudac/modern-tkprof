import { describe, expect, it } from 'vitest'
import { MIN_ZOOM_US, fitTicks, zoomedAxis } from './scale'

const full = { base: 1_000_000, span: 10_000_000 }
const win = (startTim: number, endTim: number) => ({ startTim, endTim })

describe('zoomedAxis', () => {
  it('is null without a zoom, on an empty axis, and when the zoom misses the axis', () => {
    expect(zoomedAxis(full, null)).toBeNull()
    expect(zoomedAxis(full, undefined)).toBeNull()
    expect(zoomedAxis({ base: 5, span: 0 }, win(1, 9))).toBeNull()
    expect(zoomedAxis(full, win(0, 1_000_000))).toBeNull() // ends where the axis starts
    expect(zoomedAxis(full, win(11_000_000, 12_000_000))).toBeNull() // starts where it ends
    expect(zoomedAxis(full, win(20_000_000, 21_000_000))).toBeNull()
  })

  it('pads the zoom by 5 % of its length on each side', () => {
    expect(zoomedAxis(full, win(4_000_000, 6_000_000))).toEqual({ base: 3_900_000, span: 2_200_000 })
  })

  it('cuts to the axis', () => {
    expect(zoomedAxis(full, win(1_000_000, 3_000_000))).toEqual({ base: 1_000_000, span: 2_100_000 }) // the left edge is the axis'
    expect(zoomedAxis(full, win(9_000_000, 11_000_000))).toEqual({ base: 8_900_000, span: 2_100_000 }) // the right edge is the axis'
    expect(zoomedAxis(full, win(0, 20_000_000))).toEqual(full) // a zoom wider than the axis shows all of it
    expect(zoomedAxis(full, win(500_000, 2_000_000))?.base).toBe(1_000_000) // starting before the axis
  })

  it('is at least MIN_ZOOM_US long, centred on the zoom, in whole µs', () => {
    expect(MIN_ZOOM_US).toBe(50)
    expect(zoomedAxis(full, win(5_000_000, 5_000_010))).toEqual({ base: 4_999_980, span: 50 })
    expect(zoomedAxis(full, win(5_000_000, 5_000_000))).toEqual({ base: 4_999_975, span: 50 })
    const odd = zoomedAxis(full, win(5_000_001, 5_000_100))!
    expect(Number.isInteger(odd.base) && Number.isInteger(odd.span)).toBe(true)
    expect(odd.base).toBeLessThanOrEqual(5_000_001)
    expect(odd.base + odd.span).toBeGreaterThanOrEqual(5_000_100)
  })

  it('never leaves the axis, even when the axis is shorter than the minimum', () => {
    expect(zoomedAxis({ base: 100, span: 20 }, win(105, 106))).toEqual({ base: 100, span: 20 })
    const edge = zoomedAxis(full, win(1_000_000, 1_000_010))!
    expect(edge.base).toBe(1_000_000)
    expect(edge.span).toBeGreaterThan(0)
  })
})

describe('fitTicks', () => {
  const mono = (s: string) => 7 * s.length // 7 px a character
  const at = (...xs: [number, string][]) => xs.map(([a, text]) => ({ at: a, text }))

  it('drops the tick label that runs into the end label (the lanes at 1,400 px: "11:35:35" beside "11:35:35.650")', () => {
    // 1,091 px plot: the last tick at 91.7 % is centred at 1,000 px, 28 px wide: it ends at 1,028; the end label (12 × 7 = 84 px) starts at 1,007
    const labels = at([0, '11:35:29.191'], [0.155, '11:35:30'], [0.31, '11:35:31'], [0.917, '11:35:35'])
    expect(fitTicks(labels, '11:35:35.650', 1091, mono).map((l) => l.text)).toEqual(['11:35:29.191', '11:35:30', '11:35:31'])
  })

  it('keeps a tick label that clears the end label by the gap', () => {
    // the end label (84 px) starts at 916 px; centred at 900 px a 56 px label ends at 928: dropped; centred at 850 it ends at 878, 38 px clear
    expect(fitTicks(at([0, '0'], [0.9, '11:35:35']), '11:35:35.650', 1000, mono).map((l) => l.text)).toEqual(['0'])
    expect(fitTicks(at([0, '0'], [0.85, '11:35:35']), '11:35:35.650', 1000, mono).map((l) => l.text)).toEqual(['0', '11:35:35'])
  })

  it('drops a label that runs into the one kept before it, at any width', () => {
    const labels = at([0, '11:35:29.191'], [0.05, '11:35:30'], [0.5, '11:35:31'])
    expect(fitTicks(labels, 'end', 400, mono).map((l) => l.text)).toEqual(['11:35:29.191', '11:35:31'])
    // wide: every label fits
    expect(fitTicks(labels, 'end', 4000, mono).map((l) => l.text)).toEqual(['11:35:29.191', '11:35:30', '11:35:31'])
  })

  it('starts the first label at its tick, centres the others on theirs', () => {
    // the first label (70 px) starts at 0 and ends at 70; a label centred at 80 (40 px) starts at 60: too close; centred at 100 it starts at 80
    expect(fitTicks(at([0, '0123456789'], [0.08, 'abcdef']), 'e', 1000, (s) => (s.length === 6 ? 40 : 7 * s.length)).length).toBe(1)
    expect(fitTicks(at([0, '0123456789'], [0.1, 'abcdef']), 'e', 1000, (s) => (s.length === 6 ? 40 : 7 * s.length)).length).toBe(2)
  })

  it('shows only the end label on an axis too narrow for any other', () => {
    expect(fitTicks(at([0, '11:35:29.191'], [0.5, '11:35:32']), '11:35:35.650', 120, mono)).toEqual([])
  })

  it('without a width falls back to dropping the ticks in the last 7 %', () => {
    expect(fitTicks(at([0, 'a'], [0.5, 'b'], [0.95, 'c']), 'end', 0, mono).map((l) => l.text)).toEqual(['a', 'b'])
  })
})
