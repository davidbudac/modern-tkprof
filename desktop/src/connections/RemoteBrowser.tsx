import { useState } from 'react'
import { fmtBytes } from '@lib/data/format'
import { useConnections } from './ConnectionsProvider'
import { errorText, remoteApi } from './api'
import { RemoteFileList } from './RemoteFileList'
import { choiceText, followRemote } from './remoteActions'
import type { Entry } from './model'

export { crumbs, parentOf } from './RemoteFileList'

/**
 * ssh: the files of the host (`RemoteFileList`) with what to do with them. *Open* is a tab (the engine copies the files into its
 * cache and reads the copy; the tab knows where they came from, DESIGN § Remote inputs), *Follow* a live tab over a growing file,
 * *Fetch* a copy that is kept under `remote/<connection>/` in the cache and opens nothing (the jobs panel's Open opens it).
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
  const openFiles = (paths: string[]) => bridge.openRemote(conn.id, paths)

  return (
    <RemoteFileList
      conn={conn}
      onEnter={(chosen) => openFiles(chosen.map((e) => e.path))}
      onActivate={(e) => openFiles([e.path])}
      footer={(c) => (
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
          <button onClick={() => void followRemote(cx, conn, c.chosen[0])} disabled={busy || c.chosen.length !== 1} title="Live tab over a growing file (tail -f)">
            Follow
          </button>
          <button
            className="primary"
            onClick={() => openFiles(c.chosen.map((e) => e.path))}
            disabled={busy || c.chosen.length === 0}
            title="Open in a tab: the files are copied into the cache first (the copy resumes where it stopped), and the tab remembers they are on this host"
          >
            Open{c.chosen.length > 1 ? ` ${c.chosen.length} as one trace set` : ''}
          </button>
        </footer>
      )}
    />
  )
}
