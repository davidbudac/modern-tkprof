import { useEffect, useState } from 'react'
import { isMac, viewKeyLabel, type Session } from '@lib'
import { CommandPalette, type Command } from '@lib/components/CommandPalette'
import { pages } from '../pages'
import { useWorkspace, useWorkspaceState } from './WorkspaceProvider'
import { shownViews } from './session/views'

/** Leave Cmd/Ctrl+K to Trace's line commands. Workspace commands cover every view. */
export function Commands({ session }: { session: Session | null }) {
  const [open, setOpen] = useState(false)
  const ws = useWorkspace()
  const { tabs, route } = useWorkspaceState()
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || e.isComposing || e.altKey || !e.shiftKey || e.key.toLowerCase() !== 'p') return
      if (!(isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return
      e.preventDefault()
      setOpen(true)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [])

  const commands: Command[] = []
  if (open) {
    const state = session?.store.getState()
    if (session && state?.doc) {
      for (const v of shownViews(state.doc, state)) {
        commands.push({
          id: 'view-' + v.id, group: 'Trace', label: v.label, keys: viewKeyLabel(v.key, isMac),
          checked: state.view === v.id, run: () => session.store.actions.setView(v.id),
        })
      }
    }
    commands.push({ id: 'open', label: 'Open a trace', group: 'Workspace', keys: isMac ? '⌘T' : 'Ctrl+T', run: () => ws.go({ kind: 'open' }) })
    for (const p of pages) {
      if (!p.hidden) commands.push({ id: p.id, label: p.label, group: 'Workspace', run: () => ws.go({ kind: 'page', id: p.id }) })
    }
    for (const t of tabs) {
      commands.push({ id: 'tab-' + t.key, group: 'Switch tab', label: t.title, checked: route.kind === 'tab' && route.key === t.key, run: () => ws.go({ kind: 'tab', key: t.key }) })
    }
  }
  return (
    <>
      <button className="workspace-commands" onClick={() => setOpen(true)} aria-label="Commands" aria-keyshortcuts={isMac ? 'Meta+Shift+P' : 'Control+Shift+P'}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="10" cy="10" r="7" /><path d="m15 15 6 6" />
        </svg>
        <span>Commands</span><kbd>{isMac ? '⇧⌘P' : 'Ctrl+Shift+P'}</kbd>
      </button>
      <CommandPalette commands={commands} open={open} onClose={() => setOpen(false)} recentKey={null} placeholder="Find a view, tool or open trace…" />
    </>
  )
}
