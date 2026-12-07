import { describe, expect, it } from 'vitest'
import { ledgerOrder, shadeCss, shadeRanks } from './eventshades'

describe('the Overview event shades', () => {
  it('ranks the events of each class by time, biggest first, and skips CPU and empty events', () => {
    const r = shadeRanks([
      { event: 4, role: 'userio', us: 10 },
      { event: 7, role: 'userio', us: 30 },
      { event: 2, role: 'other', us: 50 },
      { event: 9, role: 'userio', us: 20 },
      { event: -1, role: 'cpu', us: 99 },
      { event: 5, role: 'idle', us: 0 },
    ])
    expect([...r.entries()].sort((a, b) => a[0] - b[0])).toEqual([[2, 0], [4, 2], [7, 0], [9, 1]])
  })

  it('draws the first event of a class in its colour and mixes the next ones toward the surface, at most 60%', () => {
    expect(shadeCss('userio', 0)).toBe('var(--c-userio)')
    expect(shadeCss('userio', 1)).toBe('color-mix(in srgb, var(--c-userio) 80%, var(--surface-raised))')
    expect(shadeCss('idle', 5)).toBe('color-mix(in srgb, var(--c-idle) 40%, var(--surface-raised))')
  })

  it('orders the chart legend as the ledger: by event biggest first, by class by the sum of the class', () => {
    const rows = [
      { kind: 'wait', event: 3, role: 'other' as const, us: 50 },
      { kind: 'wait', event: 7, role: 'userio' as const, us: 40 },
      { kind: 'wait', event: 8, role: 'userio' as const, us: 30 },
      { kind: 'cpu', event: -1, role: 'cpu' as const, us: 20 },
      { kind: 'unaccounted', event: -1, role: 'unaccounted' as const, us: 90 },
    ]
    expect([...ledgerOrder(rows, 'event')]).toEqual([['ev3', 0], ['ev7', 1], ['ev8', 2], ['cpu', 3]])
    expect([...ledgerOrder(rows, 'class')]).toEqual([['userio', 0], ['other', 1], ['cpu', 2]])
  })
})
