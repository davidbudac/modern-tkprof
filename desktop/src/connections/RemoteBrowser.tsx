import { useState } from 'react'
import { fmtBytes } from '@lib/data/format'
import { useConnections } from './ConnectionsProvider'
import { errorText, remoteApi, type RemoteEntry } from './api'
import { RemoteFileList } from './RemoteFileList'
import { choiceText, fetchAndOpen, fetchOpenLabel, followRemote, oldestFirst, openPlan } from './remoteActions'
import type { Entry } from './model'

export { crumbs, parentOf } from './RemoteFileList'

/**
 * ssh: the files of the host (`RemoteFileList`) with what to do with them. *Open* is a tab (the engine copies the files into its
 * cache and reads the copy; the tab knows where they came from, DESIGN § Remote inputs), *Follow* a live tab over a growing file,
 * *Fetch* a copy that is kept under `remote/<connection>/` in the cache and opens nothing (the jobs panel's Open opens it).
 * Compressed files (.gz, .zip) are not read from the host: *Open* on them is a fetch whose copy opens as a local tab when it is done, and
 * *Follow* is not offered for them.
 */
export function RemoteBrowser({ conn }: { conn: Entry }) {
  const cx = useConnections()
  const { run, trackJob, bridge, notify } = cx
  const [gzip, setGzip] = useState(true)
  const [busy, setBusy] = useState(false)

  const fetchFiles = async (paths: string[], label: string) => {
    setBusy(true)
    try {
      const r = await run(conn.id, (cl) => remoteApi.fetchSsh(cl, conn.id, paths, gzip))
      trackJob({ ...r.job, localPaths: r.job.localPaths ?? (r.job.state === 'done' ? r.localPaths : undefined) }, `fetch ${label} from ${conn.name}`)
    } catch (e) {
      notify(`Fetch failed: ${errorText(e)}`, 'error')
    } finally {
      setBusy(false)
    }
  }
  const openFiles = (files: RemoteEntry[]) => {
    const plan = openPlan(files, conn.id)
    if (plan.blocked) return notify(plan.blocked, 'error')
    if (plan.kind !== 'compressed') return bridge.openRemote(conn.id, files.map((e) => e.path))
    setBusy(true)
    void fetchAndOpen(cx, conn, oldestFirst(files)).finally(() => setBusy(false))
  }

  return (
    <RemoteFileList
      conn={conn}
      onEnter={(chosen) => openFiles(chosen)}
      onActivate={(e) => openFiles([e])}
      footer={(c) => {
        const plan = openPlan(c.chosen, conn.id)
        return (
          <footer className="rb-actions">
            <span className="muted">{choiceText(c, fmtBytes)}</span>
            <span className="spacer" />
            <label className="check" title="Compress on the host while copying (Fetch)">
              <input type="checkbox" checked={gzip} onChange={(e) => setGzip(e.target.checked)} /> gzip in transit
            </label>
            <button
              onClick={() => void fetchFiles(c.chosen.map((e) => e.path), c.chosen.length === 1 ? c.chosen[0].name : `${c.chosen.length} files`).then(c.clear)}
              disabled={busy || c.chosen.length === 0}
              title={`Copy to the app's cache, under remote/${conn.id}/, and keep it. Opens nothing; a finished copy opens from the jobs panel`}
            >
              Fetch{c.chosen.length > 1 ? ` ${c.chosen.length}` : ''}
            </button>
            <button
              onClick={() => void followRemote(cx, conn, c.chosen[0])}
              disabled={busy || c.chosen.length !== 1 || !!plan.noFollow}
              title={plan.noFollow || 'Live tab over a growing file (tail -f)'}
            >
              Follow
            </button>
            <button
              className="primary"
              onClick={() => openFiles(c.chosen)}
              disabled={busy || c.chosen.length === 0 || !!plan.blocked}
              title={
                plan.blocked ||
                plan.hint ||
                'Open in a tab: the files are copied into the cache first (the copy resumes where it stopped), and the tab remembers they are on this host'
              }
            >
              {plan.kind === 'compressed' ? fetchOpenLabel(c.chosen.length) : `Open${c.chosen.length > 1 && !plan.blocked ? ` ${c.chosen.length} as one trace set` : ''}`}
            </button>
            {(plan.blocked || plan.hint) && <p className="rb-hint small muted" role="note">{plan.blocked || plan.hint}</p>}
          </footer>
        )
      }}
    />
  )
}
