// The CLI's page (`mtkprof serve`, `mtkprof html`) keeps the statement marks in localStorage, per trace path: they come back on a reload and when the same
// trace is served again (marks name statements by sql_id and text, so a trace that changed keeps those it still has). The desktop shell persists them itself,
// per content identity, with the notes. Bookmarks stay in memory here, as before: they name line numbers, which a changed file moves.
import type { TraceDoc } from '../data/doc'
import { cleanMarks } from '../data/marks'
import type { Store } from './store'

const PREFIX = 'mtkprof.marks:'

/** The key of a document's marks: its input files' paths (a trace set's in order), else the trace's path. */
export function marksKey(doc: Pick<TraceDoc, 'file'>): string {
  const fs = doc.file.files
  const p = fs && fs.length > 0 ? fs.map((f) => f.path).join('\n') : doc.file.traceFile || doc.file.path
  return p ? PREFIX + p : ''
}

function read(key: string) {
  try { const raw = localStorage.getItem(key); return raw === null ? [] : cleanMarks(JSON.parse(raw)).marks } catch { return [] }
}

function write(key: string, marks: unknown[]) {
  try { if (marks.length === 0) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(marks)) } catch { /* storage unavailable: memory only */ }
}

/**
 * Loads a document's marks when it opens (and when the document becomes another trace: a comparison's other side) and saves them whenever they change.
 * Returns the unsubscribe.
 */
export function persistMarksLocally(store: Store): () => void {
  let key = ''
  let last = store.getState().marks
  const sync = () => {
    const s = store.getState()
    const k = s.doc ? marksKey(s.doc) : ''
    if (k !== key) {
      key = k
      last = k ? read(k) : []
      if (last.length > 0 || s.marks.length > 0) store.setState({ marks: last })
      return
    }
    if (s.marks !== last) { last = s.marks; if (key) write(key, last) }
  }
  sync()
  return store.subscribe(sync)
}
