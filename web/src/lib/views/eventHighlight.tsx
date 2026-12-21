import type { MouseEvent } from 'react'
import { useActions, useStore } from '../state/session'
import { ArrowRightIcon, FunnelIcon, HighlighterIcon } from '../components/icons'

/*
 * The Overview's highlighted wait event: one event at a time, drawn out on the page's timeline (the lanes' strip and wait
 * stats, the by-event and by-class charts) and on the response-time bar. Page state only: it is not the store's selected
 * event (that one opens the details pane in Waits and Timeline).
 */

/** The highlighted event (null: none) and its toggle. */
export interface EventHighlight { event: number | null; toggle: (event: number) => void }

/**
 * The three actions of a wait event's row, shown while the row is hovered or holds the focus (always on touch screens, and the
 * highlight or filter button while it is on): highlight it on the timeline, filter the whole app to it (`store.events`, several
 * events add up), or open it in the Waits view.
 * The row carries the class `ev-row` (app.css).
 */
export function EventActions({ event, name, hl }: { event: number; name: string; hl: EventHighlight }) {
  const actions = useActions()
  const on = hl.event === event
  const only = useStore((s) => !!s.events?.has(event))
  const stop = (run: () => void) => (e: MouseEvent) => { e.stopPropagation(); run() }
  return (
    <span className={'ev-acts' + (on || only ? ' on' : '')}>
      <button type="button" className="quiet icon-btn" aria-pressed={on} onClick={stop(() => hl.toggle(event))}
        aria-label={`${on ? 'Stop highlighting' : 'Highlight'} ${name} on the timeline`} title={on ? 'stop highlighting it on the timeline' : 'highlight it on the timeline'}>
        <HighlighterIcon />
      </button>
      <FilterEventButton event={event} name={name} />
      <button type="button" className="quiet icon-btn" onClick={stop(() => { actions.selectEvent(event); actions.setView('waits') })}
        aria-label={`Open ${name} in the Waits view`} title="open it in the Waits view">
        <ArrowRightIcon />
      </button>
    </span>
  )
}

/** Filters the whole app to an event, adds it to the events filtered to, or takes it out again. */
function FilterEventButton({ event, name }: { event: number; name: string }) {
  const actions = useActions()
  const on = useStore((s) => !!s.events?.has(event))
  const others = useStore((s) => !!s.events) && !on
  const what = on ? 'Stop filtering to' : others ? 'Also keep' : 'Show only'
  return (
    <button type="button" className="quiet icon-btn" aria-pressed={on} onClick={(e) => { e.stopPropagation(); actions.toggleEvent(event) }}
      aria-label={`${what} ${name} in every view`}
      title={on ? 'take it out of the event filter' : others ? 'add it to the event filter' : 'filter every view to it: the calls it happened in, whole, and its own waits'}>
      <FunnelIcon />
    </button>
  )
}

/** The filter button alone, for a table of events (the Waits view), shown as the row's actions are, or always (`shown`). */
export function EventFilterAction({ event, name, shown }: { event: number; name: string; shown?: boolean }) {
  const on = useStore((s) => !!s.events?.has(event))
  return <span className={'ev-acts' + (on || shown ? ' on' : '')}><FilterEventButton event={event} name={name} /></span>
}
