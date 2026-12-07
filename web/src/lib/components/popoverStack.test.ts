import { describe, expect, it } from 'vitest'
import { PopoverStack } from './popoverStack'

describe('PopoverStack', () => {
  it('gives Esc to the popup opened last, then to the one under it', () => {
    const s = new PopoverStack()
    const popover = {}, menu = {}
    s.push(popover)
    expect(s.isTop(popover)).toBe(true)
    s.push(menu) // the colour menu, opened from the statement popover
    expect(s.isTop(menu)).toBe(true)
    expect(s.isTop(popover)).toBe(false) // Esc closes the menu only
    s.remove(menu)
    expect(s.isTop(popover)).toBe(true) // the next Esc closes the popover
    s.remove(popover)
    expect(s.isTop(popover)).toBe(false)
  })

  it('keeps the order when a popup under the top one closes first (a press outside both)', () => {
    const s = new PopoverStack()
    const a = {}, b = {}
    s.push(a); s.push(b)
    s.remove(a)
    expect(s.isTop(b)).toBe(true)
    s.remove(a) // twice: nothing
    expect(s.isTop(b)).toBe(true)
  })
})
