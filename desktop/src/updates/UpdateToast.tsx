import { useEffect, useState } from 'react'
import { appInfo, appVersion } from '../platform'
import { listen } from '../shell'
import { EXIT_MS, useExit } from '@lib/components/motion'
import { fmtBytes } from '@lib'
import { useEngine } from '../engine'
import { useSettings } from '../settings/settings'
import { checkForUpdate, installUpdate, RELEASES_URL, releaseUrl, updatesAvailable, useUpdateState, type UpdateState } from './updates'

/** after the start, so the check does not compete with the engine start and the workspace restore */
const START_DELAY_MS = 4_000
let checkedOnStart = false
let smokeInstalled = false

/**
 * The start's update check (setting `updateCheck`) and its toast: a newer version than the app's
 * offers Install and restart, Later (until the next start) and Skip this version (setting
 * `skippedVersion`); then the download's progress, the install, or why it failed. A failed check
 * is only logged; Settings → About shows it.
 * The app menu's Check for Updates… (macOS, `menu://check-updates`) is answered here whatever the
 * answer (`UpdateState.asked`): checking, up to date, failed, or the new version even when skipped.
 */
export function UpdateToast() {
  const { settings, update } = useSettings()
  const engine = useEngine()
  const state = useUpdateState()
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [version, setVersion] = useState('')

  useEffect(() => {
    void appVersion().then(setVersion, () => {})
    const off = listen('menu://check-updates', () => void checkForUpdate(true))
    return () => void off.then((f) => f())
  }, [])

  useEffect(() => {
    if (checkedOnStart || !settings.updateCheck || !updatesAvailable) return
    // the flag is set when the check starts: StrictMode's effect, cleanup, effect would else drop it
    const t = setTimeout(() => {
      checkedOnStart = true
      void checkForUpdate()
    }, START_DELAY_MS)
    return () => clearTimeout(t)
  }, [settings.updateCheck])

  // smoke runs of the updater (MTKPROF_SMOKE_UPDATE=page): the button's own path, once
  useEffect(() => {
    if (state.kind !== 'available' || !state.installs || smokeInstalled) return
    smokeInstalled = true
    void appInfo().then((i) => (i.smokeUpdate ? installUpdate(() => engine.restart(engine.options)) : undefined))
  }, [state, engine])

  const key = toastKey(state)
  const show = key !== null && key !== dismissed && !(state.kind === 'available' && !state.asked && state.version === settings.skippedVersion)
  const { shown, closing } = useExit(show ? state : null, EXIT_MS.fast)
  if (!shown) return null
  const restart = () => engine.restart(engine.options)

  return (
    <div className={'toast update-toast' + (closing ? ' closing' : '')} role="status" inert={closing}>
      {shown.kind === 'available' && (
        <>
          <b>mtkprof {shown.version} is available</b>
          <span className="muted">
            You have {shown.current}. <a href={releaseUrl(shown.version)} target="_blank" rel="noreferrer">What's new</a>
            {!shown.installs && shown.why ? <> The app cannot install it here: {shown.why}.</> : null}
          </span>
          <div className="toast-actions">
            <button onClick={() => void installUpdate(restart)}>{shown.installs ? 'Install and restart' : 'Download'}</button>
            <button className="quiet" onClick={() => setDismissed(key)}>Later</button>
            <button className="quiet" onClick={() => update({ skippedVersion: shown.version })}>Skip this version</button>
          </div>
        </>
      )}
      {shown.kind === 'checking' && <b>Checking for updates…</b>}
      {shown.kind === 'current' && (
        <>
          <b>mtkprof is up to date</b>
          <span className="muted">{version ? `${version} is the newest version.` : 'This is the newest version.'}</span>
          <div className="toast-actions">
            <button className="quiet" onClick={() => setDismissed(key)}>OK</button>
          </div>
        </>
      )}
      {shown.kind === 'error' && shown.during === 'check' && (
        <>
          <b>The update check failed</b>
          <span className="muted">{shown.message}</span>
          <div className="toast-actions">
            <a href={RELEASES_URL} target="_blank" rel="noreferrer">Open the releases page</a>
            <button className="quiet" onClick={() => setDismissed(key)}>Dismiss</button>
          </div>
        </>
      )}
      {shown.kind === 'downloading' && (
        <>
          <b>Downloading mtkprof {shown.version}…</b>
          <span className="progress-bar" {...(shown.total ? {} : { 'data-indeterminate': '' })}>
            <i style={shown.total ? { inlineSize: `${Math.min(100, (100 * shown.done) / shown.total)}%` } : undefined} />
          </span>
          <span className="muted small">
            {fmtBytes(shown.done)}
            {shown.total ? ` of ${fmtBytes(shown.total)}` : ''}
          </span>
        </>
      )}
      {shown.kind === 'installing' && (
        <>
          <b>Installing mtkprof {shown.version}…</b>
          <span className="muted">The app restarts when it is done and opens your tabs again.</span>
        </>
      )}
      {shown.kind === 'error' && shown.during === 'install' && (
        <>
          <b>The update to {shown.version} failed</b>
          <span className="muted">{shown.message}</span>
          <div className="toast-actions">
            <a href={releaseUrl(shown.version ?? '')} target="_blank" rel="noreferrer">Download it from the releases page</a>
            <button className="quiet" onClick={() => setDismissed(key)}>Dismiss</button>
          </div>
        </>
      )}
    </div>
  )
}

/**
 * what the toast shows, as a key "Later", "OK" and "Dismiss" hide; null: nothing (no update, or a
 * check running or failed that nobody asked for by name). An asked check has its own keys, so it
 * shows again what Later hid.
 */
function toastKey(s: UpdateState): string | null {
  switch (s.kind) {
    case 'available':
      return `available ${s.version}${s.asked ? ` ${s.asked}` : ''}`
    case 'downloading':
    case 'installing':
      return `${s.kind} ${s.version}`
    case 'checking':
    case 'current':
      return s.asked ? `${s.kind} ${s.asked}` : null
    case 'error':
      return s.during === 'install' ? `error ${s.version} ${s.message}` : s.asked ? `error check ${s.asked}` : null
    default:
      return null
  }
}
