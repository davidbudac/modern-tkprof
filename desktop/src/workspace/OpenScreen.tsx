import { useLayoutEffect, useRef, useState } from 'react'
import { useEngine } from '../engine'
import { isMac } from '@lib'
import { useConnections } from '../connections/ConnectionsProvider'
import { proposeConnection } from '../connections/draft'
import { duplicateName, fetchAndOpen, followRemote, isCompressed } from '../connections/remoteActions'
import { inApp, pickPaths } from '../platform'
import { BindSeg } from '../settings/BindSeg'
import { useSettings } from '../settings/settings'
import { ago } from '../time'
import { useWorkspace, useWorkspaceState } from './WorkspaceProvider'
import { baseName, setSummary, setTooltip, titleOf } from './traceSet'
import { kindBadge } from './optTabs'
import { originLabel, remoteSummary, remoteTooltip, specTarget, specText, splitPasted, type RemoteSpec } from './remoteSet'
import { canCompare, defaultOpenOptions, openRequest, type OpenOptions } from './workspace'
import { CompareTabsButton } from './CompareTabs'
import { FolderIcon } from '../ui/FolderIcon'
import { FolderPicker } from './FolderPicker'
import { RemotePicker } from './RemotePicker'

/**
 * The "+" tab: open files or folders (dialog, drop, path), files on an ssh host, the open options, the recent trace sets.
 * A folder lists its trace files to choose from first (`FolderPicker`); an ssh host does the same for its files (`RemotePicker`).
 */
export function OpenScreen() {
  const { pick, remotePick } = useWorkspaceState()
  if (remotePick) return <RemotePicker key={remotePick.id} pick={remotePick} />
  return pick ? <FolderPicker key={pick.id} pick={pick} /> : <OpenChoices />
}

/** What a paste left over: remote files no connection reaches (to add one), lines that cannot be used, and what was done differently from what was asked. */
interface PasteIssues {
  unmatched: { spec: RemoteSpec; lines: string[] }[]
  errors: { line: string; message: string }[]
  notes: string[]
}

function OpenChoices() {
  const ws = useWorkspace()
  const { recent, tabs, openOptions } = useWorkspaceState()
  const { status } = useEngine()
  const { settings } = useSettings()
  const cx = useConnections()
  const [issues, setIssues] = useState<PasteIssues | null>(null)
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
  /**
   * The lines of the paths box: local paths open as before (a folder lists its files to choose from); a line `user@host[:port]:/path` or
   * `ssh://user@host[:port]/path` opens through the ssh connection of that user, host and port, one tab per connection. Returns the lines left
   * in the box: those no connection reaches, and those that cannot be used.
   */
  const openPasted = (all: string[]): string[] => {
    const p = splitPasted(all, cx.entries)
    const o = options()
    const notes: string[] = []
    if (p.local.length) openPaths(p.local)
    for (const g of p.remote) {
      // a compressed file is not read from the host: it is copied whole and the copy opens as a local tab (the picker's Open does the same), in a tab of
      // its own when plain files are named with it; it does not grow, so there is nothing to follow
      const packed = g.paths.filter(isCompressed)
      const plain = g.paths.filter((x) => !isCompressed(x))
      if (packed.length) {
        const files = packed.map((path) => ({ path, name: baseName(path) }))
        const dup = duplicateName(files)
        if (dup) notes.push(`${g.connection.name}: the compressed files were not opened, two of them are named ${dup} and the copies are kept by name. Open them one at a time.`)
        else {
          void fetchAndOpen(cx, g.connection, files, { ...o, follow: undefined })
          notes.push(
            `${g.connection.name}: ${packed.length === 1 ? files[0].name : `${packed.length} compressed files`} copied first, then opened as a local tab` +
              (plain.length ? ' of its own' : o.follow ? ' (a compressed file does not grow: no follow)' : '') + '.',
          )
        }
      }
      if (!plain.length) continue
      if (o.follow && plain.length === 1) void followRemote(cx, g.connection, { path: plain[0], name: baseName(plain[0]) })
      else {
        if (o.follow) notes.push(`Follow needs one file: ${g.connection.name} opened without it.`)
        ws.open({ paths: plain, options: { ...o, follow: undefined }, remote: { connection: g.connection.id } })
      }
    }
    setIssues(p.unmatched.length || p.errors.length || notes.length ? { unmatched: p.unmatched, errors: p.errors, notes } : null)
    return [...p.unmatched.flatMap((u) => u.lines), ...p.errors.map((e) => e.line)]
  }
  const addConnection = (spec: RemoteSpec) => {
    proposeConnection({ kind: 'ssh', name: spec.host, host: spec.host, user: spec.user, port: spec.port, transport: 'auto' })
    ws.go({ kind: 'page', id: 'connections' })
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
              <button disabled={!ready} onClick={() => ws.startRemotePick(options())} title="Choose trace files on an ssh host; they are copied into the cache when opened">Open from ssh host…</button>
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
                  setPath(openPasted(lines(path)).join('\n'))
                }}
              >
                <label htmlFor="open-path">{inApp ? 'Files (.trc, .trc.gz, .zip) or folders; a folder lists its trace files to choose from' : 'Paths (dev browser mode: one per line, files or folders)'}</label>
                <span className="row">
                  <textarea id="open-path" ref={pathInput} className="mono" rows={2} placeholder="/path/to/trace.trc  or  user@host:/path/to/trace.trc" value={path} onChange={(e) => setPath(e.target.value)} spellCheck={false} aria-describedby={issues ? 'open-issues' : undefined} />
                  <button type="submit" disabled={!ready || !path.trim()}>Open →</button>
                </span>
                {issues && (
                  <ul id="open-issues" className="paste-issues small" role="status">
                    {issues.unmatched.map((u) => (
                      <li key={specTarget(u.spec)}>
                        No ssh connection reaches <b className="mono">{specTarget(u.spec)}</b> ({u.lines.length === 1 ? specText(u.spec) : `${u.lines.length} files`}).{' '}
                        <button type="button" className="link" onClick={() => addConnection(u.spec)}>Add this connection…</button>
                      </li>
                    ))}
                    {issues.errors.map((e) => <li key={e.line} className="err">{e.message}</li>)}
                    {issues.notes.map((n) => <li key={n} className="muted">{n}</li>)}
                  </ul>
                )}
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
                {recent.map((r, i) => {
                  const origin = r.set.remote ? originLabel(r.set.remote, cx.entries) : null
                  return (
                  <li key={i}>
                    <button className="recent-open" disabled={!ready} onClick={() => void ws.openOrPick(r.set)} title={origin ? remoteTooltip(origin, r.set.paths).join('\n') : setTooltip(r.set.paths)}>
                      <b className="mono recent-title">{r.dirs?.length ? <FolderIcon className="folder-mark" /> : null}<span>{titleOf(r.set.paths)}</span>{origin && <span className="kind-badge" title={`On the ssh host ${origin.name}${origin.target ? ` (${origin.target})` : ''}: copied into the cache when opened`}>ssh</span>}{kindBadge(r.kind) && <span className="kind-badge" title={kindBadge(r.kind)!.title}>{kindBadge(r.kind)!.text}</span>}</b>
                      <span className="muted small mono">{origin ? remoteSummary(origin, r.set.paths, r.files) : setSummary(r.set.paths, r.files, r.dirs)}</span>
                    </button>
                    <span className="recent-ago muted small">{r.set.options.binds !== 'keep' && `binds ${r.set.options.binds} · `}{ago(r.at)}</span>
                    <button className="recent-x quiet" onClick={() => ws.removeRecent(i)} aria-label={`Remove ${titleOf(r.set.paths)} from the recent list`}>×</button>
                  </li>
                  )
                })}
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
