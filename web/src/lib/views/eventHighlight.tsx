import type { MouseEvent } from 'react'
import { useActions } from '../state/session'
import { ArrowRightIcon, HighlighterIcon } from '../components/icons'

/*
 * The Overview's highlighted wait event: one event at a time, drawn out on the page's timeline (the lanes' strip and wait
 * stats, the by-event and by-class charts) and on the response-time bar. Page state only: it is not the store's selected
 * event (that one opens the details pane in Waits and Timeline).
 */

/** The highlighted event (null: none) and its toggle. */
export interface EventHighlight { event: number | null; toggle: (event: number) => void }

/**
 * The two actions of a wait event's row, shown while the row is hovered or holds the focus (always on touch screens, and the
 * highlight button while its event is highlighted): highlight it on the timeline, or open it in the Waits view.
 * The row carries the class `ev-row` (app.css).
 */
export function EventActions({ event, name, hl }: { event: number; name: string; hl: EventHighlight }) {
  const actions = useActions()
  const on = hl.event === event
  const stop = (run: () => void) => (e: MouseEvent) => { e.stopPropagation(); run() }
  return (
    <span className={'ev-acts' + (on ? ' on' : '')}>
      <button type="button" className="quiet icon-btn" aria-pressed={on} onClick={stop(() => hl.toggle(event))}
        aria-label={`${on ? 'Stop highlighting' : 'Highlight'} ${name} on the timeline`} title={on ? 'stop highlighting it on the timeline' : 'highlight it on the timeline'}>
        <HighlighterIcon />
      </button>
      <button type="button" className="quiet icon-btn" onClick={stop(() => { actions.selectEvent(event); actions.setView('waits') })}
        aria-label={`Open ${name} in the Waits view`} title="open it in the Waits view">
        <ArrowRightIcon />
      </button>
    </span>
  )
}
