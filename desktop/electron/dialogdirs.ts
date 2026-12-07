// Where the open and save dialogs start (`<data dir>/dialog-dirs.json`, a file of the main process,
// not a store the page can read or write). *Open files…* starts in the folder of the last trace
// opened, however it was opened (a dialog, a drop, the paths box, Recent, from outside); *Open
// folder…* in the folder above the last trace folder opened, so its neighbours are in view; save
// dialogs and the import pickers in the folder of the last report, export or import. A remembered
// folder that is gone is skipped: the dialog then starts where the system puts it (saves: the
// downloads folder). The page only names the purpose of a dialog, from a fixed list; the one path it
// may send (`noted`, a trace it opened) must be an absolute path that exists, moves nothing but the
// start of the next dialog and grants no access.

import fs from 'node:fs'
import path from 'node:path'

/** What a dialog is for: `traces` (trace files, or folders of them) or `documents` (reports, exports, imports). */
export type Place = 'traces' | 'documents'

export interface Dirs {
  /** the folder of the last trace files opened, or the last trace folder itself */
  traces?: string
  /** the folder above the last trace folder opened */
  traceFolders?: string
  /** the folder of the last file saved, or of the last file imported */
  documents?: string
}

type PlatformPath = typeof path.posix

const KEYS = ['traces', 'traceFolders', 'documents'] as const
const MAX_PATH = 4096

/** The purpose a page names, or null for a dialog that remembers nothing (the cache location, a reference bundle). */
export function placeOf(v: unknown): Place | null {
  return v === 'traces' || v === 'documents' ? v : null
}

/** An absolute path, normalized; null for anything else (relative, empty, too long, a NUL). */
export function cleanPath(v: unknown, p: PlatformPath = path): string | null {
  if (typeof v !== 'string' || !v || v.length > MAX_PATH || v.includes('\0') || !p.isAbsolute(v)) return null
  return p.normalize(v)
}

/** The folders of a `dialog-dirs.json`: what is not an absolute path is dropped. */
export function parseDirs(v: unknown, p: PlatformPath = path): Dirs {
  const out: Dirs = {}
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out
  for (const k of KEYS) {
    const c = cleanPath((v as Record<string, unknown>)[k], p)
    if (c) out[k] = c
  }
  return out
}

/** After the user opened `first` (the first pick; a folder with `directory`) for `place`. */
export function afterOpen(d: Dirs, place: Place, directory: boolean, first: string, p: PlatformPath = path): Dirs {
  if (place === 'documents') return { ...d, documents: p.dirname(first) }
  return directory ? { ...d, traces: first, traceFolders: p.dirname(first) } : { ...d, traces: p.dirname(first) }
}

/** After a save to `file`. */
export const afterSave = (d: Dirs, file: string, p: PlatformPath = path): Dirs => ({ ...d, documents: p.dirname(file) })

/** The folders a dialog may start in, best first. */
export function candidates(d: Dirs, place: Place, directory: boolean): string[] {
  const c = place === 'documents' ? [d.documents] : directory ? [d.traceFolders, d.traces] : [d.traces, d.traceFolders]
  return c.filter((x): x is string => !!x)
}

/** The folder the dialog starts in: the first candidate that is still a folder; undefined for the system's choice. */
export function startDir(d: Dirs, place: Place, directory: boolean, isDir: (p: string) => boolean): string | undefined {
  return candidates(d, place, directory).find(isDir)
}

const same = (a: Dirs, b: Dirs) => KEYS.every((k) => a[k] === b[k])

const statOf = (p: string): 'dir' | 'file' | null => {
  try {
    const s = fs.statSync(p)
    return s.isDirectory() ? 'dir' : s.isFile() ? 'file' : null
  } catch {
    return null
  }
}

/** The remembered folders, read once and written (whole, through `<file>.tmp`) when they change. */
export class DialogDirs {
  private dirs: Dirs | null = null

  constructor(
    private readonly file: () => string,
    private readonly warn: (m: string) => void = () => {},
    private readonly stat: (p: string) => 'dir' | 'file' | null = statOf,
  ) {}

  private get(): Dirs {
    if (this.dirs) return this.dirs
    try {
      this.dirs = parseDirs(JSON.parse(fs.readFileSync(this.file(), 'utf8')))
    } catch {
      // none yet, or not readable: a convenience, start without
      this.dirs = {}
    }
    return this.dirs
  }

  private set(next: Dirs) {
    if (same(this.get(), next)) return
    this.dirs = next
    const f = this.file()
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.writeFileSync(`${f}.tmp`, JSON.stringify(next, null, 2))
      fs.renameSync(`${f}.tmp`, f)
    } catch (e) {
      this.warn(`dialog folders: not saved: ${e}`)
    }
  }

  /** Where a dialog for `place` starts. */
  start(place: Place, directory: boolean): string | undefined {
    return startDir(this.get(), place, directory, (p) => this.stat(p) === 'dir')
  }

  /** The user picked `picked` in a dialog for `place`. */
  opened(place: Place, directory: boolean, picked: readonly string[]) {
    const first = cleanPath(picked[0])
    if (first) this.set(afterOpen(this.get(), place, directory, first))
  }

  /** The user saved to `file`. */
  saved(file: string) {
    const f = cleanPath(file)
    if (f) this.set(afterSave(this.get(), f))
  }

  /** The page opened a trace set some other way (`paths` as it sends them): its first path, when it is a file or folder that is there. */
  noted(paths: unknown) {
    const first = Array.isArray(paths) ? cleanPath(paths[0]) : null
    if (!first) return
    const kind = this.stat(first)
    if (kind) this.set(afterOpen(this.get(), 'traces', kind === 'dir', first))
  }
}
