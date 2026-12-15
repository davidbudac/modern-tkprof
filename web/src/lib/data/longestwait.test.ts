import { describe, expect, it } from 'vitest'
import { longestWait } from './longestwait'
import type { StmtWait } from './derive'

const w = (event: number, role: StmtWait['role'], maxUs: number, maxLine: number): StmtWait =>
  ({ event, name: `e${event}`, role, us: maxUs * 2, count: 2, maxUs, obj: -1, maxLine })

describe('longestWait', () => {
  it('picks the largest single wait, not the largest total', () => {
    expect(longestWait([w(1, 'userio', 100, 10), w(2, 'sysio', 900, 20), w(3, 'userio', 300, 30)])?.event).toBe(2)
  })
  it('skips idle waits and waits without a line', () => {
    expect(longestWait([w(1, 'idle', 5000, 10), w(2, 'userio', 900, 0), w(3, 'userio', 40, 7)])?.event).toBe(3)
  })
  it('is null when nothing qualifies', () => {
    expect(longestWait([])).toBeNull()
    expect(longestWait([w(1, 'idle', 5000, 10)])).toBeNull()
  })
})
