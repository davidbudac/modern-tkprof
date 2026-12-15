import { describe, expect, it } from 'vitest'
import type { ComponentRow } from '../data/derive'
import { NONE } from '../data/types'
import { responseLedger, topShare } from './consoleLayout'

const row = (label: string, us: number, kind: ComponentRow['kind'] = 'wait', count = 1): ComponentRow =>
  ({ label, us, count, maxUs: us, event: kind === 'wait' ? 1 : NONE, role: kind === 'cpu' ? 'cpu' : 'userio', kind })

describe('responseLedger', () => {
  it('keeps the n largest, folds the rest and sets the unaccounted residual apart', () => {
    const rows = [row('a', 50), row('CPU', 30, 'cpu', 0), row('b', 10, 'wait', 4), row('c', 5, 'wait', 6), row('zero', 0), row('unaccounted', -2, 'unaccounted', 0)]
    const l = responseLedger(rows, 2)
    expect(l.top.map((r) => r.label)).toEqual(['a', 'CPU'])
    expect(l.rest.map((r) => r.label)).toEqual(['b', 'c'])
    expect(l.restUs).toBe(15)
    expect(l.restCount).toBe(10)
    expect(l.residual?.us).toBe(-2)
  })
  it('has no residual when the profile has none', () => {
    expect(responseLedger([row('a', 1)], 6).residual).toBeNull()
  })
})

describe('topShare', () => {
  const st = (elapsed: number, idleUs = 0) => ({ elapsed, idleUs })
  it('sums the first k statements, idle between calls included', () => {
    expect(topShare([st(60, 10), st(20), st(5), st(5)], 100, 3)).toEqual({ k: 3, us: 95, share: 0.95 })
  })
  it('takes fewer than k when there are fewer, and nothing without a base', () => {
    expect(topShare([st(10)], 20, 3)).toEqual({ k: 1, us: 10, share: 0.5 })
    expect(topShare([st(10)], 0, 3)).toBeNull()
    expect(topShare([], 10, 3)).toBeNull()
  })
})
