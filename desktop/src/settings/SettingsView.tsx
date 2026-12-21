import { useCallback, useEffect, useRef, useState } from 'react'
import { fmtBytes } from '@lib'
import { BACKUP_FILE_NAME, describeMerge, mergeBackup, parseBackup, refKey, serializeBackup, type WorkspaceRef } from '../backup'
import { useConnections } from '../connections'
import { pickTextFile, saveAs } from '../files'
import { library } from '../library/library'
import { getJSON, send, useEngine, type CacheList, type CacheWipe } from '../engine'
import { appInfo, appVersion, inApp, openReleasesPage, pickFolder, type AppInfo } from '../platform'
import { BrandIcon } from '../branding/BrandIcon'
import { dirOf, titleOf } from '../workspace/traceSet'
import { useWorkspace, useWorkspaceState } from '../workspace/WorkspaceProvider'
import { openKV } from '../platform'
import { ago, fmtUptime } from '../time'
import { AssistantSection } from './AssistantSection'
import { BindSeg } from './BindSeg'
import { BindPreview, Card, Row, Switch, ThemeTiles } from './parts'
import { engineOptionsOf, sameEngineOptions, useSettings } from './settings'
import { DEFAULT_PLAN_VIZ, LINK_LIMITS, planVizUrlProblem, type PlanVizKind } from '@lib'
import { isWindows } from '../platform'
import { TrashIcon } from '../ui/icons'
import { checkForUpdate, installUpdate, updatesAvailable, useUpdateState, type UpdateState } from '../updates/updates'
import './settings.css'

const when = (iso: string) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString()
}

const APP_PROTOCOL = 1

/** The cap is set in whole GiB: `20 GB`, not fmtBytes' `20.00 GB`. */
const fmtCap = (n: number) => (n > 0 && n % 2 ** 30 === 0 ? `${n / 2 ** 30} GB` : fmtBytes(n))

/** Settings, in the order of use: opening traces, appearance, the assistant, the engine (its settings, then its facts), the index cache, backup, about. */
export function SettingsView() {
  const { settings, update } = useSettings()
  const engine = useEngine()
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [app, setApp] = useState('…')
  useEffect(() => {
    appInfo().then(setInfo, () => {})
  }, [engine.addr])
  useEffect(() => {
    appVersion().then(setApp, () => setApp('?'))
  }, [])
  const wanted = engineOptionsOf(settings)
  const pending = !sameEngineOptions(wanted, engine.options ?? {})

  return (
    <div className="page settings cp cp-page cp-settings">
      <header className="cp-head">
        <h1>Settings</h1>
        <span className="cp-sub">mtkprof {app} · engine {engine.status}</span>
      </header>
      <div className="cp-cols cp-set-cols">
      <SettingsIndex />
      <div className="settings-body">

        <section id="settings-opening" className="cp-panel" aria-labelledby="settings-opening-h">
          <div className="cp-ph"><h2 id="settings-opening-h">Opening traces</h2></div>
          <Card>
            <Row
              label="Default bind values"
              desc="What a newly opened trace keeps of its bind values. The open screen can change it per trace"
              extra={<BindPreview mode={settings.binds} salt={settings.salt} />}
            >
              <BindSeg value={settings.binds} onChange={(binds) => update({ binds })} />
            </Row>
            {settings.binds === 'redact' && (
              <Row label="Redaction salt" htmlFor="redact-salt" desc="Equal values match across traces redacted with the same salt. Empty: a random salt per open">
                <input id="redact-salt" type="text" className="mono" value={settings.salt} placeholder="random per open" onChange={(e) => update({ salt: e.target.value })} spellCheck={false} />
              </Row>
            )}
            <Row label="Start empty" htmlFor="start-empty" desc="Do not re-open the last session's traces when the app starts">
              <Switch id="start-empty" checked={settings.startEmpty} onChange={(startEmpty) => update({ startEmpty })} />
            </Row>
          </Card>
        </section>

        <section id="settings-appearance" className="cp-panel" aria-labelledby="settings-appearance-h">
          <div className="cp-ph"><h2 id="settings-appearance-h">Appearance</h2></div>
          <Card>
            <Row label="Theme" desc="System follows the light or dark setting of your computer" stack>
              <ThemeTiles value={settings.theme} onChange={(theme) => update({ theme })} />
            </Row>
          </Card>
        </section>

        <section id="settings-planviz" className="cp-panel" aria-labelledby="settings-planviz-h">
          <div className="cp-ph"><h2 id="settings-planviz-h">Plan visualizer</h2></div>
          <PlanVizSection />
        </section>

        <section id="settings-assistant" className="cp-panel" aria-labelledby="settings-assistant-h">
          <div className="cp-ph"><h2 id="settings-assistant-h">Assistant</h2></div>
          <AssistantSection />
        </section>

        <section id="settings-engine" className="cp-panel" aria-labelledby="settings-engine-h">
          <div className="cp-ph"><h2 id="settings-engine-h">Engine</h2></div>
          <Card>
            <div className="engine-head" data-status={engine.status}>
              <span className="dot" aria-hidden />
              <div className="set-text">
                <span className="set-label">Engine {engine.status}</span>
                <span className="set-desc mono">
                  {engine.version ?? '–'} · protocol {engine.protocol ?? '–'}
                  {engine.restarts > 0 && ` · ${engine.restarts} automatic restart${engine.restarts === 1 ? '' : 's'}`}
                </span>
              </div>
              {engine.health && <span className="engine-up">up {fmtUptime(engine.health.uptime)}</span>}
              <button className={pending ? 'primary' : undefined} disabled={engine.status === 'starting'} onClick={() => void engine.restart(wanted)}>
                Restart engine
              </button>
            </div>
            {pending && <div className="set-note warn-text">Restart the engine to apply the changes. Open traces re-open from the cache</div>}
            <Row label="Cache location" htmlFor="cache-dir" desc="Where the index cache lives. Applies on restart" stack>
              <input
                id="cache-dir"
                type="text"
                className="mono grow"
                value={settings.cacheDir ?? ''}
                placeholder={info?.defaultCacheDir ?? 'default'}
                onChange={(e) => update({ cacheDir: e.target.value.trim() || null })}
                spellCheck={false}
              />
              {inApp && (
                <button onClick={() => void pickFolder('Index cache location').then((d) => d && update({ cacheDir: d }))}>
                  Change…
                </button>
              )}
              <button disabled={!settings.cacheDir} onClick={() => update({ cacheDir: null })}>
                Default
              </button>
              {info && <small className="in-use mono">In use: {info.cacheDir}</small>}
            </Row>
            <Row label="Cache cap" htmlFor="cache-cap" desc="Least recently used entries go first. Empty uses the engine's default. Applies on restart">
              <span className="unit-input">
                <input
                  id="cache-cap"
                  type="number"
                  min={1}
                  step={1}
                  className="num"
                  value={settings.cacheCapGB ?? ''}
                  placeholder={engine.health ? String(Math.round(engine.health.cache.cap / 2 ** 30)) : ''}
                  onChange={(e) => {
                    const n = Number(e.target.value)
                    update({ cacheCapGB: e.target.value === '' || !(n > 0) ? null : Math.round(n) })
                  }}
                />
                <span aria-hidden>GiB</span>
              </span>
            </Row>
            <dl className="kv set-foot">
              <dt>Binary</dt>
              <dd className="mono">{info?.enginePath ?? '–'}</dd>
              <dt>Listening</dt>
              <dd className="mono">{engine.addr ?? '–'}</dd>
              <dt>Protocol</dt>
              <dd className="mono">{engine.protocol ?? '–'} <span className="muted">(the app speaks {APP_PROTOCOL})</span></dd>
            </dl>
          </Card>
        </section>

        <section id="settings-cache" className="cp-panel" aria-labelledby="settings-cache-h">
          <div className="cp-ph"><h2 id="settings-cache-h">Index cache</h2></div>
          <CacheEntries />
        </section>

        <section id="settings-backup" className="cp-panel" aria-labelledby="settings-backup-h">
          <div className="cp-ph"><h2 id="settings-backup-h">Backup</h2></div>
          <BackupSection />
        </section>

        <section id="settings-about" className="cp-panel" aria-labelledby="settings-about-h">
          <details className="rollout about">
            <summary className="cp-ph"><h2 id="settings-about-h">About</h2><span className="cp-ph-aside">mtkprof {app}</span></summary>
            <Card>
              <div className="about-brand">
                <BrandIcon className="brand-icon-about" motion="once" />
                <div className="set-text">
                  <span className="about-name">mtkprof <span className="mono muted">{app}</span></span>
                  <span className="set-desc">Oracle SQL trace analyzer: the desktop app around the mtkprof engine</span>
                </div>
              </div>
              {info && (
                <dl className="kv set-pad">
                  <dt>Settings and workspace</dt>
                  <dd className="mono">{info.dataDir}</dd>
                  <dt>Logs</dt>
                  <dd className="mono">{info.logDir}</dd>
                </dl>
              )}
              <UpdateRows app={app} />
              <div className="set-foot">Licensed under the Apache License 2.0. © 2026 David Budac</div>
            </Card>
          </details>
        </section>
      </div>
      </div>
    </div>
  )
}

/** Settings → About: the start's update check, and a check or an install now. */
function UpdateRows({ app }: { app: string }) {
  const { settings, update } = useSettings()
  const engine = useEngine()
  const state = useUpdateState()
  const busy = state.kind === 'checking' || state.kind === 'downloading' || state.kind === 'installing'
  return (
    <>
      <Row label="Check for updates on start" htmlFor="update-check" desc="Asks the mtkprof releases on GitHub for a newer version when the app starts">
        <Switch id="update-check" checked={settings.updateCheck} onChange={(updateCheck) => update({ updateCheck })} />
      </Row>
      <Row label="Updates" desc={updatesAvailable ? updateText(state, app, settings.skippedVersion) : 'Not in the dev browser mode'}>
        {state.kind === 'available' ? (
          <button onClick={() => void installUpdate(() => engine.restart(engine.options))}>{state.installs ? 'Install and restart' : 'Download'}</button>
        ) : (
          <button onClick={() => void checkForUpdate()} disabled={!updatesAvailable || busy}>Check now</button>
        )}
        <button className="quiet" onClick={() => void openReleasesPage()}>Releases page</button>
      </Row>
    </>
  )
}

function updateText(s: UpdateState, app: string, skipped: string): string {
  switch (s.kind) {
    case 'idle':
      return `mtkprof ${app}. New versions come from the releases page`
    case 'checking':
      return 'Checking for a newer version…'
    case 'current':
      return `mtkprof ${app} is the newest version (checked ${new Date(s.at).toLocaleTimeString()})`
    case 'available':
      return `mtkprof ${s.version} is available${s.version === skipped ? ' (skipped: not offered on start)' : ''}${s.installs ? '' : `; download it from the releases page (${s.why ?? 'the app cannot install it here'})`}`
    case 'downloading':
      return `Downloading mtkprof ${s.version}…${s.total ? ` ${Math.round((100 * s.done) / s.total)}%` : ''}`
    case 'installing':
      return `Installing mtkprof ${s.version}; the app restarts when it is done`
    case 'error':
      return s.during === 'check' ? `The check failed: ${s.message}` : `The update to ${s.version} failed: ${s.message}`
  }
}

const SECTIONS = [
  { id: 'settings-opening', label: 'Opening traces' },
  { id: 'settings-appearance', label: 'Appearance' },
  { id: 'settings-planviz', label: 'Plan visualizer' },
  { id: 'settings-assistant', label: 'Assistant' },
  { id: 'settings-engine', label: 'Engine' },
  { id: 'settings-cache', label: 'Index cache' },
  { id: 'settings-backup', label: 'Backup' },
  { id: 'settings-about', label: 'About' },
]

/** How far below the scroller's top a section's heading may sit and still count as the one being read. */
const READ_LINE = 96

/** The nearest ancestor that scrolls (the frame's main area). */
function scrollerOf(el: HTMLElement | null): HTMLElement | null {
  for (let p = el?.parentElement ?? null; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY
    if (o === 'auto' || o === 'scroll') return p
  }
  return null
}

/** The section index beside the page on wide windows (hidden by CSS otherwise); it marks the section being read. */
function SettingsIndex() {
  const ref = useRef<HTMLElement>(null)
  const [current, setCurrent] = useState(SECTIONS[0].id)
  /** a clicked entry stays marked while its scroll runs (and when the page ends before its section reaches the top), until the user scrolls */
  const pinned = useRef(false)
  useEffect(() => {
    const scroller = scrollerOf(ref.current)
    if (!scroller) return
    const unpin = () => { pinned.current = false }
    const spy = () => {
      if (pinned.current) return
      const top = scroller.getBoundingClientRect().top
      const atEnd = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2
      let at = SECTIONS[0].id
      for (const s of SECTIONS) {
        const el = document.getElementById(s.id)
        if (el && el.getBoundingClientRect().top - top <= READ_LINE) at = s.id
      }
      setCurrent(atEnd && scroller.scrollTop > 0 ? SECTIONS[SECTIONS.length - 1].id : at)
    }
    spy()
    scroller.addEventListener('scroll', spy, { passive: true })
    const user = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const
    for (const t of user) scroller.addEventListener(t, unpin, { passive: true })
    return () => {
      scroller.removeEventListener('scroll', spy)
      for (const t of user) scroller.removeEventListener(t, unpin)
    }
  }, [])
  const go = (id: string) => {
    const el = document.getElementById(id)
    if (!el) return
    // About is a rollout: open it, as the engine menu does, so the section can reach the top
    const d = el.querySelector('details')
    if (d) d.open = true
    pinned.current = true
    setCurrent(id)
    el.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }
  return (
    <nav ref={ref} className="settings-index cp-panel" aria-label="Settings sections">
      <div className="cp-ph"><span className="cp-ph-title">Preferences</span></div>
      <div className="cp-list">
        {SECTIONS.map((s) => (
          <a key={s.id} href={`#${s.id}`} aria-current={current === s.id ? 'true' : undefined} onClick={(e) => { e.preventDefault(); go(s.id) }}>
            {s.label}
          </a>
        ))}
      </div>
    </nav>
  )
}

const BACKUP_FILTER = [{ name: 'JSON', extensions: ['json'] }]

/** Portable backup plus explicitly selected investigation metadata. */
function BackupSection() {
  const cx = useConnections()
  const { settings, update } = useSettings()
  const { tabs } = useWorkspaceState()
  const ws = useWorkspace()
  const [references, setReferences] = useState<WorkspaceRef[]>([])
  useEffect(() => { void openKV('investigation-backup.json').then(async (kv) => setReferences((await kv.get<WorkspaceRef[]>('references')) ?? [])) }, [])
  const [include, setInclude] = useState({ annotations: false, settings: false, workspace: false })
  const running = useRef(false)
  const [working, setWorking] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const run = (f: () => Promise<string | null>) => {
    if (running.current) return
    running.current = true
    setWorking(true)
    void f().then(
      (text) => text && setMsg({ ok: true, text }),
      (e: unknown) => setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }),
    ).finally(() => { running.current = false; setWorking(false) })
  }
  const exportAll = async () => {
    const lib = await library.all()
    const conns = cx.entries.map(({ source: _, ...c }) => c)
    const archived = include.workspace ? (await (await openKV('investigation-backup.json')).get<WorkspaceRef[]>('references')) ?? [] : []
    const investigation = Object.values(include).some(Boolean) ? {
      ...(include.annotations ? { annotations: await ws.exportInvestigationAnnotations() } : {}),
      ...(include.settings ? { settings: { theme: settings.theme, binds: settings.binds, startEmpty: settings.startEmpty } } : {}),
      ...(include.workspace ? { workspace: [...archived, ...tabs.filter((t) => t.origin === 'paths').map((t): WorkspaceRef => ({ paths: t.set.paths, ...(t.set.remote ? { remote: t.set.remote } : null) }))] } : {}),
    } : undefined
    const to = await saveAs(BACKUP_FILE_NAME, serializeBackup(conns, lib, investigation), BACKUP_FILTER, 'Export backup')
    return to ? `Exported ${conns.length} connection${conns.length === 1 ? '' : 's'} and ${lib.length} saved pivot${lib.length === 1 ? '' : 's'}.` : null
  }
  const importAll = async () => {
    const f = await pickTextFile(BACKUP_FILTER, 'Import connections and library')
    if (!f) return null
    const b = parseBackup(f.text)
    if (b.fatal) throw new Error(`Import of ${f.name} failed: ${b.fatal}`)
    const m = mergeBackup(cx.local, await library.all(), b)
    cx.replaceLocal(m.connections)
    await library.replaceAll(m.library)
    const i = b.investigation
    if (include.annotations && i?.annotations) await ws.importInvestigationAnnotations(i.annotations)
    if (include.settings && i?.settings) update(i.settings)
    if (include.workspace && i?.workspace) {
      const kv = await openKV('investigation-backup.json')
      const existing = (await kv.get<WorkspaceRef[]>('references')) ?? []
      const unique = new Map([...existing, ...i.workspace].map((r) => [refKey(r), r]))
      const refs = [...unique.values()]
      await kv.set('references', refs)
      setReferences(refs)
    }
    return describeMerge(m.counts, b) + (i ? ' Optional metadata imported only for checked categories. Workspace references are retained without opening traces.' : '')
  }
  return (
    <Card>
      <Row label="Export a backup" desc="The connection definitions and the saved Pivot configurations, as one JSON file. Passwords and passphrases stay out; they are asked for on use">
        <button disabled={working} onClick={() => run(exportAll)}>Export backup…</button>
      </Row>
      <Row label="Import a backup" desc="Merges by id: a connection is replaced, a saved pivot only when the imported one is newer">
        <button disabled={working} onClick={() => run(importAll)}>Import…</button>
      </Row>
      <Row label="Also export and import" desc="Notes and paths may contain sensitive information. Never included: raw traces, credentials, redaction salts, engine paths and URLs" stack>
        <div className="checks" role="group" aria-label="Optional investigation metadata">
          <label className="check"><input type="checkbox" checked={include.annotations} onChange={(e) => setInclude({ ...include, annotations: e.target.checked })} />Notes and bookmarks (merge newer entries)</label>
          <label className="check"><input type="checkbox" checked={include.settings} onChange={(e) => setInclude({ ...include, settings: e.target.checked })} />Appearance and opening defaults</label>
          <label className="check"><input type="checkbox" checked={include.workspace} onChange={(e) => setInclude({ ...include, workspace: e.target.checked })} />Workspace path references (open manually after import)</label>
        </div>
      </Row>
      {references.length > 0 && (
        <Row label="Imported workspace references" desc="Paths refer to the original computer. Open a reference explicitly using current bind defaults; missing files report an error" stack>
          <ul className="refs">
            {references.map((ref) => (
              <li key={refKey(ref)}>
                <span className="mono small">{ref.remote ? `${cx.entries.find((c) => c.id === ref.remote!.connection)?.name ?? ref.remote.connection}: ` : ''}{ref.paths.join(', ')}</span>
                <button onClick={() => ws.open({ paths: ref.paths, options: { binds: settings.binds, salt: settings.salt || undefined }, ...(ref.remote ? { remote: ref.remote } : null) })}>Open reference</button>
              </li>
            ))}
          </ul>
        </Row>
      )}
      {msg && (
        <div className={'set-note ' + (msg.ok ? 'muted' : 'warn-text')} role="status">
          {msg.text}
        </div>
      )}
    </Card>
  )
}

/** `GET /engine/cache` with Remove per entry and Wipe; open entries are kept. */
function CacheEntries() {
  const { client, status } = useEngine()
  const [list, setList] = useState<CacheList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [confirm, setConfirm] = useState(false)

  const reload = useCallback(() => {
    if (!client) return
    getJSON<CacheList>(client, '/engine/cache').then(
      (l) => {
        setList(l)
        setError(null)
      },
      (e) => setError(String(e)),
    )
  }, [client])
  useEffect(() => {
    if (status === 'ready') reload()
  }, [status, reload])

  const remove = async (identity: string) => {
    if (!client) return
    try {
      await send(client, 'DELETE', `/engine/cache/${encodeURIComponent(identity)}`)
      setNote(null)
    } catch (e) {
      setNote(String(e))
    }
    reload()
  }
  const wipe = async () => {
    setConfirm(false)
    if (!client) return
    try {
      const w = await send<CacheWipe>(client, 'DELETE', '/engine/cache')
      setNote(`Removed ${w.removed.length} entr${w.removed.length === 1 ? 'y' : 'ies'} (${fmtBytes(w.bytes)})${w.skipped.length ? `; kept ${w.skipped.length} that an open trace uses` : ''}.`)
    } catch (e) {
      setNote(String(e))
    }
    reload()
  }
  const pct = list && list.cap > 0 ? (100 * list.bytes) / list.cap : 0

  return (
    <Card className="cache-entries">
      <div className="cache-head">
        <div className="cache-fig">
          <span className="cache-used">{list ? fmtBytes(list.bytes) : '–'}</span>
          <span className="set-desc">
            {list ? `of ${fmtCap(list.cap)} · ${list.entries} entr${list.entries === 1 ? 'y' : 'ies'}` : 'Usage…'}
          </span>
        </div>
        <span className="actions">
          <button onClick={reload}>Refresh</button>
          {confirm ? (
            <>
              <button className="danger" onClick={() => void wipe()}>Wipe all entries</button>
              <button onClick={() => setConfirm(false)}>Keep</button>
            </>
          ) : (
            <button className="danger" onClick={() => setConfirm(true)} disabled={!list?.entries}>Wipe cache…</button>
          )}
        </span>
        {list && list.cap > 0 && (
          <span className="cache-meter" role="img" aria-label={`${Math.round(pct)} % of the cap`}>
            <i style={{ inlineSize: pct > 0 ? `max(2px, ${Math.min(100, pct)}%)` : 0 }} />
          </span>
        )}
      </div>
      {error && <div className="set-note warn-text">{error}</div>}
      {note && <div className="set-note muted">{note}</div>}
      {list && list.items.length > 0 && (
        <details className="rollout cache-list">
          <summary>{list.entries} entr{list.entries === 1 ? 'y' : 'ies'}</summary>
          <table className="cache-table">
            <thead>
              <tr>
                <th>Trace</th>
                <th className="num">Size</th>
                <th>Last used</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {[...list.items]
                .sort((a, b) => Date.parse(b.lastUsed) - Date.parse(a.lastUsed))
                .map((it) => (
                  <tr key={it.identity}>
                    <td>
                      <span className="cache-paths" title={it.paths.join('\n')}>
                        <span className="mono small">{it.paths.length ? titleOf(it.paths) : it.identity.slice(0, 16)}</span>
                        {it.paths.length > 0 && dirOf(it.paths[0]) && <small className="muted mono">{dirOf(it.paths[0])}</small>}
                      </span>
                      {it.open && <span className="badge info">open</span>}
                    </td>
                    <td className="num mono">{fmtBytes(it.bytes)}</td>
                    <td className="small" title={when(it.lastUsed)}>{ago(it.lastUsed) || it.lastUsed}</td>
                    <td>
                      <button className="quiet icon-btn" disabled={it.open} aria-label={`Remove ${it.paths.length ? titleOf(it.paths) : it.identity.slice(0, 16)} from the cache`}
                        title={it.open ? 'an open trace uses it' : 'remove this entry'} onClick={() => void remove(it.identity)}>
                        <TrashIcon />
                      </button>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </details>
      )}
    </Card>
  )
}

const PLAN_VIZ_KINDS: { id: PlanVizKind; label: string; title: string }[] = [
  { id: 'builtin', label: 'Built-in', title: 'The visualizer that ships with this mtkprof, in a window of the app' },
  { id: 'hosted', label: 'Hosted', title: DEFAULT_PLAN_VIZ },
  { id: 'custom', label: 'Custom URL', title: 'A copy you run yourself, e.g. npm run dev of ora-explain-plan-viz' },
]

/** Where "Open in plan viz" sends a plan: applied at once to every plan of every tab (no engine restart). */
function PlanVizSection() {
  const { settings, update } = useSettings()
  const [draft, setDraft] = useState(settings.planVizUrl)
  const problem = planVizUrlProblem(draft)
  const what: Record<PlanVizKind, string> = {
    builtin: 'Plans open in a window of the app with the visualizer that ships with this version of mtkprof: offline, no length limit. Copy link copies a link to the hosted visualizer.',
    hosted: `Plans open in your browser at ${DEFAULT_PLAN_VIZ} (online; the site counts page views, never plans).${isWindows ? ` Windows hands at most about ${LINK_LIMITS.windowsShell.toLocaleString('en-US')} characters to the browser: a longer link says so and offers Copy link and Copy JSON.` : ''}`,
    custom: `Plans open in your browser at this URL, e.g. a local copy of ora-explain-plan-viz (npm run dev).${settings.planVizUrl ? '' : ' Until it is set, plans open in the built-in visualizer.'}`,
  }
  return (
    <Card>
      <Row label="Open plans in" desc="Every Open in plan viz and Copy link uses it, in every tab. Applies at once">
        <span className="seg" role="group" aria-label="Plan visualizer">
          {PLAN_VIZ_KINDS.map((k) => (
            <button key={k.id} aria-pressed={settings.planViz === k.id} title={k.title} onClick={() => update({ planViz: k.id })}>
              {k.label}
            </button>
          ))}
        </span>
      </Row>
      {settings.planViz === 'custom' && (
        <Row label="URL" htmlFor="planviz-url" desc="http or https; the plan travels in the link's fragment only" stack>
          <input
            id="planviz-url"
            type="url"
            className="mono grow"
            value={draft}
            placeholder="http://localhost:5173/"
            aria-invalid={draft !== '' && !!problem}
            onChange={(e) => {
              setDraft(e.target.value)
              if (!planVizUrlProblem(e.target.value)) update({ planVizUrl: e.target.value.trim() })
              else if (e.target.value.trim() === '') update({ planVizUrl: '' })
            }}
            spellCheck={false}
          />
          {draft !== '' && problem && <small className="in-use warn-text" role="alert">{problem}; plans keep using {settings.planVizUrl || 'the built-in visualizer'}</small>}
        </Row>
      )}
      <div className="set-note">{what[settings.planViz]}</div>
    </Card>
  )
}

