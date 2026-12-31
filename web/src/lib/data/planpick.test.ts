import { describe, expect, it } from 'vitest'
import { askedOutside, dumpIndex, plansShown } from './planpick'

const dumps = (...ids: number[]) => ids.map((id) => ({ id }))

describe('the plan dumps of a statement', () => {
  it('are all of them without a narrowed selection, else the scoped ones', () => {
    expect(plansShown(dumps(64, 68, 71), null, null)).toEqual(dumps(64, 68, 71))
    expect(plansShown(dumps(64, 68, 71), [68], null)).toEqual(dumps(68))
    expect(plansShown(dumps(64, 68, 71), [], null)).toEqual([])
  })

  it('include the dump a link asked for, whatever the window and the filter leave', () => {
    // the window leaves no dump of the statement: the asked one is still shown, and marked as outside
    expect(plansShown(dumps(19), [], 19)).toEqual(dumps(19))
    expect(askedOutside([], 19)).toBe(true)
    expect(plansShown(dumps(64, 68, 71), [71], 64)).toEqual(dumps(64, 71)) // in the order of the trace
    expect(askedOutside([71], 64)).toBe(true)
    expect(askedOutside([64, 71], 64)).toBe(false)
    expect(askedOutside(null, 64)).toBe(false) // nothing narrowed
    expect(askedOutside([71], null)).toBe(false)
    expect(plansShown(dumps(64), [64], 99)).toEqual(dumps(64)) // a dump of another statement adds nothing
  })

  it('the picked dump is kept by id when the list changes under it', () => {
    expect(dumpIndex(dumps(64, 68, 71, 74, 77), 71)).toBe(2)
    expect(dumpIndex(dumps(71, 74, 77), 71)).toBe(0) // the scoped statistics arrived: still dump 71, not index 2 (77)
    expect(dumpIndex(dumps(64, 68, 71), null)).toBe(2) // none picked: the latest
    expect(dumpIndex(dumps(74, 77), 71)).toBe(1) // gone: the latest
    expect(dumpIndex([], 71)).toBe(-1)
  })
})
