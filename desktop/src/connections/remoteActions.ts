import type { ApiClient } from '@lib/data/client'
import { errorText, remoteApi, type RemoteEntry } from './api'
import type { Connections } from './ConnectionsProvider'
import type { Entry } from './model'
import type { OpenOptions } from '../workspace/workspace'

/** "12 files", "3 of 12 shown" and what is ticked: the line the list's footers start with. */
export function choiceText(c: { chosen: RemoteEntry[]; shown: number; total: number }, size: (bytes: number) => string): string {
  const files = c.total ? `${c.shown} file${c.shown === 1 ? '' : 's'}${c.shown !== c.total ? ' shown' : ''}` : ''
  const ticked = c.chosen.length > 0 ? ` · ${c.chosen.length} selected, ${size(c.chosen.reduce((a, e) => a + e.size, 0))}` : ''
  return files + ticked
}

/** The files in the order they were written (oldest first, then by name): the order of a trace set, as the folder picker opens one. */
export function oldestFirst<T extends { name: string; modTime: string }>(files: readonly T[]): T[] {
  const at = (f: T) => (Number.isNaN(Date.parse(f.modTime)) ? 0 : Date.parse(f.modTime))
  return [...files].sort((a, b) => at(a) - at(b) || a.name.localeCompare(b.name))
}

/**
 * Follows a file on an ssh host: a live tab over `tail -f` (`POST /engine/connections/{id}/follow`, DESIGN § Remote). After an engine
 * restart the tab follows again, the connection being registered on the new engine first. Failures are notices.
 */
export async function followRemote(cx: Connections, conn: Entry, f: { path: string; name: string }): Promise<void> {
  try {
    const follow = async (cl: ApiClient) => {
      const r = await remoteApi.follow(cl, conn.id, f.path)
      cx.trackJob(r.job, `follow ${f.name} on ${conn.name}`)
      if (!r.session) throw new Error('the engine answered without a session')
      return { session: r.session, job: r.job }
    }
    const r = await cx.run(conn.id, follow)
    cx.bridge.attachSession(r, { title: f.name, live: true, reopen: (cl) => cx.runOn(cl, conn.id, follow) })
    cx.notify(`Following ${f.name}: a live tab is open; closing it stops the follow.`)
  } catch (e) {
    cx.notify(`Follow failed: ${errorText(e)}`, 'error')
  }
}

// ---- compressed files ---------------------------------------------------------------------------------------------------------
//
// A trace set on an ssh host is read from the host; a compressed file (.gz, .zip) is not: it is copied whole first and the copy is
// opened as a local tab (DESIGN § Compressed traces, REMOTE § A compressed file). Open does that for a selection of compressed files,
// the same on the open screen's picker, the Connections page and a pasted `user@host:/path/x.trc.gz` line.

/** A compressed file by its name or path: opened from the host by copying it first, never read there. */
export const isCompressed = (name: string): boolean => /\.(gz|zip)$/i.test(name)

/** `gzip`, `zip` or '' for a file that is not compressed: the small tag of its row. */
export const compressedKind = (name: string): 'gzip' | 'zip' | '' => (/\.gz$/i.test(name) ? 'gzip' : /\.zip$/i.test(name) ? 'zip' : '')

/** The tooltip of that tag. */
export const COMPRESSED_TITLE = "Compressed: Open copies the whole file into the app's cache and opens the copy. Nothing is unpacked on the host."

/** What Open does with a selection, and what it cannot do (the footers of the picker and the Connections page say it). */
export interface OpenPlan {
  /** nothing selected, plain trace files (read from the host), compressed files (copied, then the copy is opened), or both */
  kind: 'none' | 'plain' | 'compressed' | 'mixed'
  /** why Open cannot go on ("" when it can) */
  blocked: string
  /** one line for a compressed selection: what Open does ("" for any other) */
  hint: string
  /** why *Follow* cannot be used with this selection ("" when it can) */
  noFollow: string
}

/** The button of a selection of compressed files: `Fetch and open the copy`, for several `Fetch and open 3 copies as one trace set`. */
export const fetchOpenLabel = (n: number): string => (n > 1 ? `Fetch and open ${n} copies as one trace set` : 'Fetch and open the copy')

export const MIXED_REASON = 'Open the compressed files and the plain ones separately: a compressed file is copied first, a plain one is read from the host.'
export const NO_FOLLOW_REASON = 'A compressed file does not grow, so it cannot be followed.'

/** The plan for the files selected on connection `connection` (its id: the copies are kept under `remote/<id>/` in the cache). */
export function openPlan(files: readonly { name: string }[], connection: string): OpenPlan {
  const packed = files.filter((f) => isCompressed(f.name)).length
  const kind = files.length === 0 ? 'none' : packed === 0 ? 'plain' : packed === files.length ? 'compressed' : 'mixed'
  return {
    kind,
    blocked: kind === 'mixed' ? MIXED_REASON : '',
    hint: kind === 'compressed' ? `Copied whole into the app's cache (kept under remote/${connection}/), then the copy opens as a tab that does not follow the host.` : '',
    noFollow: packed > 0 ? NO_FOLLOW_REASON : '',
  }
}

/** The first file name that two of the paths share (the copies are kept by name, so such files cannot be fetched together), or null. */
export function duplicateName(files: readonly { path: string; name: string }[]): string | null {
  const seen = new Map<string, string>()
  for (const f of files) {
    const at = seen.get(f.name)
    if (at !== undefined && at !== f.path) return f.name
    seen.set(f.name, f.path)
  }
  return null
}

/**
 * Opens compressed files of a host: copies them whole (the fetch job of `POST /engine/connections/{id}/fetch`, shown in the jobs panel
 * like any fetch) and opens the copies as one local tab when the job is done. A fetch that fails or is cancelled opens nothing and says
 * so once, in the jobs panel; the job goes on if the screen that started it is left. `files` are in the order the set is opened in.
 * Returns whether the job was started (a refusal, such as two files of one name, is a notice and returns false).
 */
export async function fetchAndOpen(cx: Connections, conn: Entry, files: readonly { path: string; name: string }[], options?: OpenOptions): Promise<boolean> {
  const dup = duplicateName(files)
  if (dup) {
    cx.notify(`Not opened: two of the files are named ${dup}, and the copies are kept by name. Open them one at a time.`, 'error')
    return false
  }
  try {
    // already compressed: gzip in transit would only spend the host's time
    const r = await cx.run(conn.id, (cl) => remoteApi.fetchSsh(cl, conn.id, files.map((f) => f.path), false))
    const what = files.length === 1 ? files[0].name : `${files.length} files`
    cx.trackJob({ ...r.job, localPaths: r.job.localPaths ?? (r.job.state === 'done' ? r.localPaths : undefined) }, `fetch ${what} from ${conn.name}, then open`, true, options)
    return true
  } catch (e) {
    cx.notify(`Fetch failed: ${errorText(e)}`, 'error')
    return false
  }
}
