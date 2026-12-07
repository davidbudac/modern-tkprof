/**
 * The popups open now, in the order they opened: Esc closes only the last one (the colour menu opened from the statement popover,
 * not the popover under it); the next Esc the one under it.
 */
export class PopoverStack {
  private open: object[] = []
  push(p: object): void { this.open.push(p) }
  remove(p: object): void { const i = this.open.lastIndexOf(p); if (i >= 0) this.open.splice(i, 1) }
  /** Whether `p` is the popup Esc closes now. */
  isTop(p: object): boolean { return this.open.length > 0 && this.open[this.open.length - 1] === p }
}

/** The stack of the popups `usePopover` places. */
export const popovers = new PopoverStack()
