import { useLayoutEffect, useRef, useState } from 'react'
import { useEngine } from '../engine'
import { isMac } from '@lib'
import { inApp, pickPaths } from '../platform'
import { BindSeg } from '../settings/BindSeg'
import { useSettings } from '../settings/settings'
import { ago } from '../time'
import { useWorkspace, useWorkspaceState } from './WorkspaceProvider'
import { setSummary, setTooltip, titleOf } from './traceSet'
import { kindBadge } from './optTabs'
import { canCompare, defaultOpenOptions, openRequest, type OpenOptions } from './workspace'
import { CompareTabsButton } from './CompareTabs'
import { FolderIcon } from '../ui/FolderIcon'
import { FolderPicker } from './FolderPicker'

/**
 * The "+" tab: open files or folders (dialog, drop, path), the open options, the recent trace sets.
 * A folder lists its trace files to choose from first (`FolderPicker`).
 */
export function OpenScreen() {
  const { pick } = useWorkspaceState()
  return pick ? <FolderPicker key={pick.id} pick={pick} /> : <OpenChoices />
}

function OpenChoices() {
  const ws = useWorkspace()
  const { recent, tabs, openOptions } = useWorkspaceState()
  const { status } = useEngine()
  const { settings } = useSettings()
  // The options live in the workspace (a drop anywhere on this screen opens with them); each visit starts from the settings' defaults.
  useLayoutEffect(() => ws.setOpenOptions(defaultOpenOptions(settings)), [])
  const { binds, follow } = openOptions
  const salt = openOptions.salt ?? ''
  const set = (patch: Partial<OpenOptions>) => ws.setOpenOptions({ ...openOptions, ...patch })
  const [path, setPath] = useState('')
  const [dir, setDir] = useState('')
  const dirInput = useRef<HTMLInputElement>(null)
  const pathInput = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const ready = status === 'ready'
  const options = (): OpenOptions => openRequest(openOptions)

  const openPaths = (paths: string[] | null) => {
    if (!paths?.length) return
    void ws.openOrPick({ paths, options: options() })
  }
  const pick = (folder: boolean) => void pickPaths(folder).then(openPaths, (e) => console.error('open dialog:', e))
  const lines = (text: string) => text.split('\n').map((p) => p.trim()).filter(Boolean)
  const inDir = (name: string) => (dir.trim() ? `${dir.trim().replace(/[\\/]+$/, '')}/${name}` : name)

  // The dev browser has no dialogs and no paths: "Open files…" takes the names from a file input
  // (resolved against the folder field), "Open folder…" opens the folder typed in the field.
  const openFiles = () => (inApp ? pick(false) : fileInput.current?.click())
  const openFolder = () => {
    if (inApp) return pick(true)
    if (dir.trim()) openPaths([dir.trim()])
    else dirInput.current?.focus()
  }
  const onFiles = (files: FileList | null) => {
    const names = Array.from(files ?? [], (f) => inDir(f.name))
    if (fileInput.current) fileInput.current.value = ''
    if (!names.length) return
    if (dir.trim()) openPaths(names)
    else {
      setPath(names.join('\n'))
      pathInput.current?.focus()
    }
  }

  const recentHead = (
    <div className="cp-ph">
      <h2 id="recent-h">Recent</h2>
      <span className="cp-ph-aside">This device</span>
    </div>
  )

  return (
    <div className="open-screen cp cp-page cp-open">
      <header className="cp-head">
        <h1>Open a trace</h1>
        <span className="cp-sub">{ready ? 'Trace files, folders or a trace set' : 'Waiting for the engine…'}</span>
        <span className="cp-actions">
          <button onClick={() => ws.go({ kind: 'page', id: 'tracing' })}>Make a 10046 trace</button>
          <button onClick={() => ws.go({ kind: 'page', id: 'connections' })}>Connections</button>
        </span>
      </header>
      <div className="cp-cols">
        <section className="open-main cp-stack" aria-label="Open">
          <div className="drop-zone cp-hero">
            <svg className="cp-hero-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14" />
            </svg>
            <h2>Drop trace files or a folder here</h2>
            <p>Several Oracle 10046 files open as one trace set; an optimizer (10053) trace or a dump opens in a tab of its own.</p>
            <p className="actions">
              <button className="primary" disabled={!ready} onClick={openFiles}>Open files…</button>
              <button disabled={!ready} onClick={openFolder}>Open folder…</button>
              {!inApp && <input ref={fileInput} type="file" multiple hidden onChange={(e) => onFiles(e.target.files)} />}
            </p>
            <span className="cp-wait">{ready ? 'or drop them anywhere on the window' : 'Waiting for the engine…'}</span>
          </div>

          <section className="cp-panel" aria-labelledby="open-paths-h">
            <div className="cp-ph">
              <h2 id="open-paths-h">Or paste paths</h2>
              <span className="cp-ph-aside">One per line</span>
            </div>
            <div className="cp-inset">
              {!inApp && (
                <div className="path-form">
                  <label htmlFor="open-dir">Folder (dev browser mode: the engine reads it; also the base of the picked file names)</label>
                  <input id="open-dir" ref={dirInput} type="text" className="mono" placeholder="/path/to/folder" value={dir} onChange={(e) => setDir(e.target.value)} spellCheck={false} />
                </div>
              )}
              <form
                className="path-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  openPaths(lines(path))
                  setPath('')
                }}
              >
                <label htmlFor="open-path">{inApp ? 'Files (.trc, .trc.gz, .zip) or folders; a folder lists its trace files to choose from' : 'Paths (dev browser mode: one per line, files or folders)'}</label>
                <span className="row">
                  <textarea id="open-path" ref={pathInput} className="mono" rows={2} placeholder="/path/to/trace.trc" value={path} onChange={(e) => setPath(e.target.value)} spellCheck={false} />
                  <button type="submit" disabled={!ready || !path.trim()}>Open →</button>
                </span>
              </form>
            </div>
          </section>

          <section className="cp-panel open-opts" aria-labelledby="open-opts-h">
            <div className="cp-ph">
              <h2 id="open-opts-h">Open options</h2>
              <span className="cp-ph-aside">
                <button className="cp-link" onClick={() => ws.go({ kind: 'page', id: 'settings' })}>Defaults →</button>
              </span>
            </div>
            <div className="cp-row">
              <span className="cp-row-text">
                <b>Bind values</b>
                <span>Applied to the traces opened from this screen. {binds === 'redact' ? 'Equal values match across traces redacted with the same salt.' : 'Redacting asks for a salt.'}</span>
              </span>
              <span className="cp-row-control">
                {binds === 'redact' && (
                  <label className="small muted cp-salt">
                    Salt <input type="text" value={salt} onChange={(e) => set({ salt: e.target.value })} placeholder="random per open" />
                  </label>
                )}
                <BindSeg value={binds} onChange={(b) => set({ binds: b })} />
              </span>
            </div>
            <div className="cp-row">
              <label className="cp-row-text" htmlFor="open-follow">
                <b>Follow as it grows</b>
                <span>Live: the trace refreshes while the file grows. One file at a time.</span>
              </label>
              <span className="cp-row-control">
                <input id="open-follow" type="checkbox" role="switch" className="switch" checked={!!follow} onChange={(e) => set({ follow: e.target.checked })} />
              </span>
            </div>
          </section>

          <p className="muted small key-tip">
            {isMac
              ? <>Keys: <kbd>⌘1</kbd>…<kbd>⌘9</kbd> views of a trace · <kbd>⌃1</kbd>…<kbd>⌃9</kbd> open traces · hold <kbd>⌘</kbd> or <kbd>⌃</kbd> to see which is which</>
              : <>Keys: <kbd>Ctrl+1</kbd>…<kbd>Ctrl+9</kbd> views of a trace · <kbd>Alt+1</kbd>…<kbd>Alt+9</kbd> open traces · hold <kbd>Ctrl</kbd> or <kbd>Alt</kbd> to see which is which</>}
          </p>
        </section>

        <div className="cp-stack">
          <section className="recent cp-panel" aria-labelledby="recent-h">
            {recentHead}
            {recent.length === 0 && <p className="cp-empty small">Nothing yet.</p>}
            {recent.length > 0 && (
              <ul>
                {recent.map((r, i) => (
                  <li key={i}>
                    <button className="recent-open" disabled={!ready} onClick={() => void ws.openOrPick(r.set)} title={setTooltip(r.set.paths)}>
                      <b className="mono recent-title">{r.dirs?.length ? <FolderIcon className="folder-mark" /> : null}<span>{titleOf(r.set.paths)}</span>{kindBadge(r.kind) && <span className="kind-badge" title={kindBadge(r.kind)!.title}>{kindBadge(r.kind)!.text}</span>}</b>
                      <span className="muted small mono">{setSummary(r.set.paths, r.files, r.dirs)}</span>
                    </button>
                    <span className="recent-ago muted small">{r.set.options.binds !== 'keep' && `binds ${r.set.options.binds} · `}{ago(r.at)}</span>
                    <button className="recent-x quiet" onClick={() => ws.removeRecent(i)} aria-label={`Remove ${titleOf(r.set.paths)} from the recent list`}>×</button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {tabs.filter(canCompare).length >= 2 && (
            <section className="compare-card cp-panel" aria-labelledby="compare-card-h">
              <div className="cp-ph">
                <h2 id="compare-card-h">Compare two open traces</h2>
              </div>
              <div className="cp-row">
                <span className="cp-row-text">
                  <b>Baseline and candidate</b>
                  <span>A fixed snapshot of the whole traces: SQL, CPU, elapsed time, waits and plan changes (deltas are B minus A). Needs two ready, non-live tabs.</span>
                </span>
                <span className="cp-row-control"><CompareTabsButton /></span>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
