import { useEffect, useRef, useState } from 'react'
import { fmtBytes } from '@lib/data/format'
import { useEngine } from '../engine'
import { useConnections } from '../connections/ConnectionsProvider'
import { RemoteFileList } from '../connections/RemoteFileList'
import { choiceText, fetchAndOpen, fetchOpenLabel, followRemote, oldestFirst, openPlan } from '../connections/remoteActions'
import { address, type Entry } from '../connections/model'
import { useWorkspace } from './WorkspaceProvider'
import type { RemotePick } from './workspace'

/** The connection chosen last (a UI preference, kept in the webview's localStorage). */
const LAST = 'mtkprof.open.remoteConnection'
const lastConnection = () => {
  try {
    return localStorage.getItem(LAST)
  } catch {
    return null
  }
}

/**
 * Files on an ssh host, opened from the "+" tab (DESIGN § Remote inputs): choose a connection, browse its trace directories like the
 * Connections page does, tick files and open them as one tab. The engine copies them into its cache first (the tab shows the copy), and
 * the tab, the recent list and a restored workspace remember where they came from. One file with "Follow as it grows" is a live tab.
 * Enter opens, Esc goes back; nothing is opened until the user does.
 */
export function RemotePicker({ pick }: { pick: RemotePick }) {
  const ws = useWorkspace()
  const cx = useConnections()
  const { status } = useEngine()
  const ssh = cx.entries.filter((e) => e.kind === 'ssh')
  const [chosenId, setChosenId] = useState<string | null>(() => lastConnection())
  const conn = ssh.find((e) => e.id === chosenId) ?? (ssh.length === 1 ? ssh[0] : null)
  const [follow, setFollow] = useState(!!pick.options.follow)
  const ready = status === 'ready'

  const choose = (c: Entry) => {
    setChosenId(c.id)
    try {
      localStorage.setItem(LAST, c.id)
    } catch {
      // not remembered
    }
  }

  /**
   * Opens the ticked files: one live tab for a single file with Follow on, else one tab with them as a set (the oldest first, as they were traced).
   * Compressed files are not read from the host: they are copied whole and the copy opens as a local tab when the copy is done (the jobs panel shows
   * it); the picker is left once the copy has started, and a copy that fails opens nothing. Compressed and plain files do not open together.
   */
  const openFiles = (c: Entry, files: { path: string; name: string; modTime: string }[]) => {
    if (!files.length || !ready) return
    const plan = openPlan(files, c.id)
    if (plan.blocked) {
      cx.notify(plan.blocked, 'error')
      return
    }
    if (plan.kind === 'compressed') {
      void fetchAndOpen(cx, c, oldestFirst(files), { ...pick.options, follow: undefined }).then((started) => {
        if (started) ws.closePick()
      })
      return
    }
    ws.closePick()
    if (follow && files.length === 1) {
      void followRemote(cx, c, files[0])
      return
    }
    ws.open({ paths: oldestFirst(files).map((f) => f.path), options: { ...pick.options, follow: undefined }, remote: { connection: c.id } })
  }

  // Esc leaves the picker: a field or a modal that wants it first (the filter, a prompt that is asking for a password) keeps it
  const esc = useRef(() => {})
  esc.current = () => ws.closePick()
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"]')) return
      e.preventDefault()
      esc.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="folder-pick remote-pick cp cp-page cp-fp">
      <header className="cp-head fp-head">
        <h1><span>{conn ? conn.name : 'Open from an ssh host'}</span></h1>
        <span className={'cp-sub fp-paths' + (conn ? ' mono' : '')}>{conn ? address(conn) : 'Choose the host the trace files are on'}</span>
        <span className="cp-actions fp-back">
          <button onClick={() => ws.closePick()} aria-label="Back to the open screen">
            <span aria-hidden>←</span> Open a trace
          </button>
        </span>
      </header>

      <section className="cp-panel" aria-labelledby="rp-h">
        <div className="cp-ph">
          <h2 id="rp-h">ssh host</h2>
          <span className="cp-ph-aside">{ssh.length > 0 ? 'Copied into the cache when opened; nothing is written on the host' : ''}</span>
        </div>
        {ssh.length === 0 ? (
          <div className="cp-inset rp-none">
            <p>{cx.loaded ? 'There is no ssh connection yet.' : 'Reading the connections…'}</p>
            <p className="muted small">Add the host on the Connections page (user, host and port; the password or key is asked when the app first connects), then come back here to choose its trace files.</p>
            <p>
              <button className="primary" onClick={() => ws.go({ kind: 'page', id: 'connections' })}>Go to Connections</button>
            </p>
          </div>
        ) : (
          <>
            <div className="cp-inset rp-conns" role="group" aria-label="ssh connections">
              {ssh.map((c) => (
                <button key={c.id} className="chip" aria-pressed={c.id === conn?.id} onClick={() => choose(c)} title={address(c)}>
                  {c.name}
                  <span className="muted small mono"> {address(c)}</span>
                </button>
              ))}
            </div>
            {conn && (
              <div className="cp-inset">
                <RemoteFileList
                  key={conn.id}
                  conn={conn}
                  onEnter={(chosen) => openFiles(conn, chosen)}
                  onActivate={(e) => openFiles(conn, [e])}
                  footer={(c) => {
                    const plan = openPlan(c.chosen, conn.id)
                    const packed = plan.kind === 'compressed'
                    const live = follow && !plan.noFollow
                    return (
                      <footer className="rb-actions rp-actions">
                        <span className="small">
                          {c.chosen.length === 0 ? <span className="muted">Select the files to open (double-click opens one).</span> : <b>{choiceText(c, fmtBytes)}</b>}
                          {pick.options.binds !== 'keep' && <span className="muted"> · binds {pick.options.binds}</span>}
                          {live && c.chosen.length > 1 && <span className="muted"> · a set of several opens without follow</span>}
                        </span>
                        <span className="spacer" />
                        <label className="check" title={plan.noFollow || 'A live tab over the growing file (tail -f); one file at a time. Bind values stay as they are.'}>
                          <input type="checkbox" checked={live} disabled={!!plan.noFollow} onChange={(e) => setFollow(e.target.checked)} /> Follow as it grows
                          {plan.noFollow && <span className="muted"> (a compressed file does not grow)</span>}
                        </label>
                        <button className="primary" disabled={!ready || c.chosen.length === 0 || !!plan.blocked} title={plan.blocked || plan.hint || undefined} onClick={() => openFiles(conn, c.chosen)}>
                          {packed ? fetchOpenLabel(c.chosen.length) : plan.blocked ? 'Open' : live && c.chosen.length === 1 ? 'Follow' : c.chosen.length > 1 ? `Open ${c.chosen.length} as one trace set` : 'Open'}
                        </button>
                        {(plan.blocked || plan.hint) && <p className="rb-hint small muted" role="note">{plan.blocked || plan.hint}</p>}
                      </footer>
                    )
                  }}
                />
              </div>
            )}
          </>
        )}
      </section>
    </div>
  )
}
