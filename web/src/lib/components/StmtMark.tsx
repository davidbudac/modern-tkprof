import { useMemo, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type { TraceDoc } from '../data/doc'
import type { ID } from '../data/types'
import { stmtRef, type StmtRef } from '../data/annotations'
import { MARK_COLORS, docMarks, markColorLabel, markCss, type DocMarks, type MarkColor, type StmtMark } from '../data/marks'
import { useActions, useStore } from '../state/session'
import { usePopover } from './usePopover'
import type { PopAnchor } from './popoverPlace'
import '../styles/marks.css'

/** The document's statement marks (pinned, coloured), resolved to statement ids. */
export function useDocMarks(doc: TraceDoc): DocMarks {
  const marks = useStore((s) => s.marks)
  return useMemo(() => docMarks(doc, marks), [doc, marks])
}

/** A statement's mark and the ref an edit goes under (the mark's own, so an edit changes that mark and does not add another for the same statement). */
export function useStmtMark(doc: TraceDoc, id: ID): { mark: StmtMark | undefined; ref: StmtRef | null } {
  const m = useDocMarks(doc).byId.get(id)
  const st = doc.statements[id]
  const ref = useMemo(() => m?.stmt ?? (st ? stmtRef(st) : null), [m, st])
  return { mark: m, ref }
}

/** A mark colour's dot, before a sql_id (decorative: the link's title names the colour). */
export const MarkDot = ({ color, className }: { color: MarkColor; className?: string }) => (
  <i className={'mk-dot' + (className ? ' ' + className : '')} style={{ '--mk': markCss(color) } as CSSProperties} aria-hidden="true" />
)

/** The pin (lucide `pin`), filled when on. */
export const PinIcon = ({ on }: { on?: boolean }) => (
  <svg className="icon" viewBox="0 0 24 24" width="1em" height="1em" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d="M12 17v5" />
    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
  </svg>
)

/**
 * A statement's pin and colour: the pin toggles it at the top of the Statements list (pinned without a colour, it takes the next free one), the swatch opens the
 * colour menu (six colours and None). `keys`: name the Statements view's keys in the tooltips (`p`, `c`). `quiet`: the buttons of a list row, shown on hover, focus
 * and the selected row, and always when on (marks.css).
 */
export function StmtMarkControls({ doc, id, keys, quiet, className }: { doc: TraceDoc; id: ID; keys?: boolean; quiet?: boolean; className?: string }) {
  const actions = useActions()
  const { mark, ref } = useStmtMark(doc, id)
  const [menu, setMenu] = useState<PopAnchor | null>(null)
  const st = doc.statements[id]
  if (!st || !ref) return null
  const label = doc.label(st)
  const pinned = !!mark?.pinned, color = mark?.color
  const stop = (e: { stopPropagation(): void }) => e.stopPropagation()
  return (
    <span className={'mk-ctl' + (quiet ? ' quiet-ctl' : '') + (pinned ? ' is-pinned' : '') + (color ? ' is-colored' : '') + (className ? ' ' + className : '')}
      onClick={stop} onDoubleClick={stop}>
      <button type="button" className="mk-pin" aria-pressed={pinned} aria-label={pinned ? `Unpin ${label}` : `Pin ${label} to the top`}
        title={pinned ? `unpin: back to its place in the list${keys ? ' (p)' : ''}` : `pin to the top of the statement list${color ? '' : ', in a colour of its own'}${keys ? ' (p)' : ''}`}
        onClick={() => actions.pinStmt(ref)}>
        <PinIcon on={pinned} />
      </button>
      <button type="button" className="mk-sw-btn" aria-haspopup="dialog" aria-expanded={menu !== null}
        aria-label={color ? `Colour of ${label}: ${markColorLabel[color]}` : `Colour ${label}`}
        title={`${color ? `${markColorLabel[color]}: ` : ''}a colour for this statement: its lines are tinted in it in the Trace view${keys ? ' (c: the next colour)' : ''}`}
        style={color ? ({ '--mk': markCss(color) } as CSSProperties) : undefined}
        onPointerDown={stop /* the open menu's outside-press close would close it before this click reopens it: the click toggles */}
        onClick={(e) => {
          if (menu) { setMenu(null); return }
          e.currentTarget.focus({ preventScroll: true }) // where the menu gives focus back (Safari does not focus a clicked button)
          const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom, rect: r })
        }}>
        <i className={'mk-sw' + (color ? '' : ' none')} aria-hidden="true" />
      </button>
      {menu && <ColorMenu anchor={menu} label={label} color={color} onPick={(c) => { actions.colorStmt(ref, c); setMenu(null) }} onClose={() => setMenu(null)} />}
    </span>
  )
}

/**
 * The colour menu: a row of swatches and None, on `document.body` under the swatch button; ← → move, Enter or Space picks, Esc closes
 * the menu (only the menu when it was opened from the statement popover) and gives focus back to the swatch.
 */
function ColorMenu({ anchor, label, color, onPick, onClose }: { anchor: PopAnchor; label: string; color?: MarkColor; onPick(c: MarkColor | null): void; onClose(): void }) {
  const root = usePopover(anchor, onClose, [anchor])
  const first = color ? MARK_COLORS.indexOf(color) : MARK_COLORS.length
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const bs = [...(root.current?.querySelectorAll<HTMLButtonElement>('button.mk-opt') ?? [])]
    const i = bs.indexOf(document.activeElement as HTMLButtonElement)
    const to = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? i + 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? bs.length - 1 : null
    if (to !== null && bs.length > 0) { e.preventDefault(); bs[(to + bs.length) % bs.length].focus() }
    e.stopPropagation() // the view's keys (j, k, p, c) stay out while the menu is open
  }
  return createPortal(
    // a press inside stops here: a popover the controls sit in (the statement popover) would take it for a press outside it and close
    <div className="mk-menu" ref={root} role="dialog" aria-label={`Colour of ${label}`} onKeyDown={onKey} onPointerDown={(e) => e.stopPropagation()}>
      <div className="mk-opts" role="radiogroup" aria-label="Colours">
        {MARK_COLORS.map((c, i) => (
          <button key={c} type="button" role="radio" className="mk-opt" aria-checked={c === color} data-first={i === first ? '' : undefined} aria-label={markColorLabel[c]} title={markColorLabel[c]}
            style={{ '--mk': markCss(c) } as CSSProperties} onClick={() => onPick(c)}>
            <i className="mk-sw" aria-hidden="true" />
          </button>
        ))}
        <button type="button" role="radio" className="mk-opt mk-none" aria-checked={!color} data-first={first === MARK_COLORS.length ? '' : undefined} title="no colour" onClick={() => onPick(null)}>None</button>
      </div>
    </div>,
    document.body,
  )
}
