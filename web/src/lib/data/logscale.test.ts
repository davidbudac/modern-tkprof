import { describe, expect, it } from 'vitest'
import { binRange, logBin, logTicks, logX, type LogTick } from './logscale'

describe('logBin', () => {
  it('is floor(10 · log10(us))', () => {
    // the ends of the modes of io_waits.trc and think_time.trc (docs/PLAN-VIEWS-2.md § 2)
    expect([59, 339, 1457, 3120].map(logBin)).toEqual([17, 25, 31, 34])
    expect([120, 542, 202_832, 503_306, 2_003_112, 4_003_074].map(logBin)).toEqual([20, 27, 53, 57, 63, 66])
    expect([1, 1.2, 1.3, 2, 9, 9.99].map(logBin)).toEqual([0, 0, 1, 3, 9, 9])
  })

  it('puts what is under 1 µs, and what is no duration, in bin 0', () => {
    expect([0, 0.5, 0.999, -3, NaN].map(logBin)).toEqual([0, 0, 0, 0, 0])
  })

  it('starts a bin at each power of ten and ends one just under it', () => {
    for (let d = 1, p = 10; d <= 15; d++, p *= 10) {
      expect(logBin(p)).toBe(10 * d)
      expect(logBin(p - 1)).toBe(10 * d - 1)
    }
  })

  it('agrees with binRange', () => {
    for (const us of [1, 2, 3, 7, 13, 99, 100, 101, 126, 1258, 1259, 79_432, 79_433, 1_000_000, 36_514_970]) {
      const [from, to] = binRange(logBin(us))
      expect(from).toBeLessThanOrEqual(us)
      expect(to).toBeGreaterThan(us)
    }
  })
})

describe('binRange', () => {
  it('gives whole powers of ten at the start of a decade', () => {
    expect(binRange(0)[0]).toBe(1)
    expect(binRange(9)[1]).toBe(10)
    expect(binRange(30)[0]).toBe(1000)
    expect(binRange(59)[1]).toBe(1_000_000)
  })

  it('joins the bins without a hole', () => {
    for (let b = 0; b < 80; b++) expect(binRange(b)[1]).toBe(binRange(b + 1)[0])
    expect(binRange(31)[0]).toBeCloseTo(1258.925, 3)
    expect(binRange(34)[1]).toBeCloseTo(3162.278, 3)
  })
})

const us = (t: LogTick[]) => t.map((x) => x.us)

describe('logTicks', () => {
  it('are the powers of ten over two decades or more', () => {
    const t = logTicks(28, 1_163_517) // the swarm of d9hwy62gq06du
    expect(us(t)).toEqual([100, 1000, 10_000, 100_000, 1_000_000])
    expect(t.map((x) => x.label)).toEqual(['100 µs', '1 ms', '10 ms', '100 ms', '1 s'])
    expect(t.every((x) => x.major)).toBe(true)
    expect(us(logTicks(1000, 100_000))).toEqual([1000, 10_000, 100_000]) // two decades exactly, the ends are ticks
  })

  it('add 2 and 5 under two decades', () => {
    const t = logTicks(1360, 15_437) // the commits of bj3vuf8xjj7px
    expect(us(t)).toEqual([2000, 5000, 10_000])
    expect(t.map((x) => x.major)).toEqual([false, false, true])
    expect(t.map((x) => x.label)).toEqual(['2 ms', '5 ms', '10 ms'])
    expect(us(logTicks(1, 99))).toEqual([1, 2, 5, 10, 20, 50])
  })

  it('fall back to every multiple, then to the ends, on a short axis', () => {
    expect(us(logTicks(28, 43))).toEqual([30, 40])
    expect(us(logTicks(310, 390))).toEqual([310, 390])
    expect(logTicks(310, 390).map((x) => x.label)).toEqual(['310 µs', '390 µs'])
    expect(us(logTicks(500, 500))).toEqual([500])
  })

  it('do not go under 1 µs or backwards', () => {
    expect(us(logTicks(0, 20))).toEqual([1, 2, 5, 10, 20])
    expect(us(logTicks(-5, 0))).toEqual([1])
    expect(us(logTicks(100, 3))).toEqual([100])
  })

  it('label with the lib\'s durations', () => {
    expect(logTicks(1_000_000, 1e10).map((x) => x.label)).toEqual(['1 s', '10 s', '1.7 min', '16.7 min', '2.78 h'])
  })
})

describe('logX', () => {
  it('places a duration by its logarithm', () => {
    expect(logX(1, 1, 1_000_000, 600)).toBe(0)
    expect(logX(1000, 1, 1_000_000, 600)).toBeCloseTo(300, 9)
    expect(logX(1_000_000, 1, 1_000_000, 600)).toBe(600)
    expect(logX(200, 100, 10_000, 100)).toBeCloseTo(50 * Math.log10(2), 9)
  })

  it('puts a value off the axis at its nearer end', () => {
    expect(logX(0, 10, 1000, 200)).toBe(0)
    expect(logX(5, 10, 1000, 200)).toBe(0)
    expect(logX(1e9, 10, 1000, 200)).toBe(200)
    expect(logX(NaN, 10, 1000, 200)).toBe(0)
  })

  it('starts the axis at 1 µs when it is given less, and is 0 on an axis without length', () => {
    expect(logX(10, 0, 100, 200)).toBeCloseTo(100, 9)
    expect(logX(50, 50, 50, 200)).toBe(0)
    expect(logX(70, 100, 3, 200)).toBe(0)
  })

  it('is monotonic and puts the ticks inside the axis', () => {
    let last = -1
    for (const t of logTicks(28, 1_163_517)) {
      const x = logX(t.us, 28, 1_163_517, 800)
      expect(x).toBeGreaterThan(last)
      expect(x).toBeLessThanOrEqual(800)
      last = x
    }
  })
})
