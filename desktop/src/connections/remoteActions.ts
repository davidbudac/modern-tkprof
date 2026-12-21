import type { ApiClient } from '@lib/data/client'
import { errorText, remoteApi, type RemoteEntry } from './api'
import type { Connections } from './ConnectionsProvider'
import type { Entry } from './model'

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
