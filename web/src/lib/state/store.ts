import type { TraceDoc } from '../data/doc'
import type { CompareData } from '../data/load'
import type { ID } from '../data/types'
import type { Fact } from '../data/pivot'
import type { Annotation, StmtRef } from '../data/annotations'
import { cycleColor, markOf, nextColor, patchMark, pinMark, type MarkColor, type StmtMark } from '../data/marks'
import { pivotConfigOf, resolvePivotConfig, type PivotConfig } from '../data/pivotconfig'
import { contextsWithin, effectiveContexts, fileCount, normalizeFiles } from '../data/fileset'
import type { KindGroup } from '../data/callkinds'
import { startView, viewFits } from '../data/optdoc'
import { DEFAULT_THINK_US } from '../data/experiences'
import { eventKeep } from '../data/eventkeep'

export type View = 'dump' | 'opt' | 'overview' | 'statements' | 'waits' | 'blocks' | 'timeline' | 'sessions' | 'pivot' | 'events' | 'raw' | 'lines' | 'compare'
  | 'annotations' | 'reports' | 'cut' // desktop shell views

/** How the Statements list is ranked. */
export type StmtSortKey = 'first' | 'resp' | 'self' | 'cpu' | 'waits' | 'idle' | 'execs' | 'rows' | 'disk' | 'query' | 'hard' | 'errors'

/** The Statements list's own controls (the filter text, hide recursive SYS statements, the ranking); they survive leaving the view and switching tabs. */
export interface StmtListState { q: string; hideSys: boolean; sort: StmtSortKey }

export interface TimeWindow { startTim: number; endTim: number }

/** A block range `[lo, hi)` of one file. */
export interface BlockRange { file: number; lo: number; hi: number }

/**
 * One step of the I/O map's zoom: a time range (null: the whole scope) and the block ranges each zoomed panel shows (keyed by the
 * panel's key, `f12` or `o108609`; a panel not in it shows all its blocks).
 */
export interface IOZoom { range: TimeWindow | null; blocks: Record<string, BlockRange[]> }

/** Two zoom steps show the same thing. */
export function sameIOZoom(a: IOZoom, b: IOZoom): boolean {
  if ((a.range?.startTim ?? null) !== (b.range?.startTim ?? null) || (a.range?.endTim ?? null) !== (b.range?.endTim ?? null)) return false
  const ka = Object.keys(a.blocks), kb = Object.keys(b.blocks)
  const same = (x: BlockRange[], y: BlockRange[] | undefined) => !!y && x.length === y.length && x.every((r, i) => r.file === y[i].file && r.lo === y[i].lo && r.hi === y[i].hi)
  return ka.length === kb.length && ka.every((k) => same(a.blocks[k], b.blocks[k]))
}

/** A block of an Overview lane: a statement's merged call interval (a phase segment or a wait stretch of it). */
export interface LaneBlock { stmt: ID; startTim: number; endTim: number }

export type Side = 'a' | 'b'

export interface Selection {
  stmt: ID | null
  event: ID | null
  call: ID | null
  exec: { cursor: ID; execNo: number } | null
}

/** A bookmarked trace line (kept in the store; the desktop shell persists them as annotations). */
export interface Bookmark {
  file: number; line: number; label: string
  /** a note on the line (an annotation of kind `line`) and when it was last edited (ms since the epoch) */
  note?: string; updated?: number
}

/** The Pivot view's configuration (the scope is the store's window, contexts and idle flag). */
export interface PivotState {
  fact: Fact
  /** one or two dimension ids */
  by: string[]
  /** measure id the rows are sorted by, per fact */
  sort: Record<Fact, string>
  limit: number
  /** only the rows of this statement / (waits) event */
  stmt: ID | null
  event: ID | null
  /** shown above the table: what an applied saved configuration could not resolve */
  notice: string | null
}

/**
 * A live session (`mtkprof follow -serve`, an engine follow session): the document is replaced by every new snapshot
 * (`followLive`, data/live.ts). `state`: `live` while the server follows the file, `ended` once it has stopped (the last
 * snapshot stays), `error` while the connection fails (retried after a backoff).
 */
export interface LiveStatus {
  state: 'live' | 'ended' | 'error'
  /** the server's revision of the document shown (`X-Rev`) */
  rev: number
  /** when the document shown arrived (ms since the epoch) */
  updated: number
  /** the user paused the updates (the document stays as it is) */
  paused: boolean
  error: string | null
  /** with `error`: the next attempt at this time (ms since the epoch) */
  retryAt: number | null
}

/** A request to the 10053 view: open dump `dump` and, with `line`, that line of the file. */
export interface OptGo { dump: number; line?: number; seq: number }

/** A request to the dump reader: select this node and/or go to this line of the file. */
export interface DumpGo { node?: string; line?: number; seq: number }

/** The Lines view's position: `seq` changes when something outside asks it to move to `line` (a deep link, a jump), clicks inside only update `line`. */
export interface LinesView {
  file: number; line: number; seq: number
  /** with the `seq` change: the deep link moves the view without re-picking the statement, execution and event at the line */
  keep?: boolean
}

/** A request to the statement inspector: show statement `stmt`'s plan dump `plan` as Row flow; a new `seq` is a new request (the object map's links). */
export interface PlanGo { stmt: ID; plan: ID; seq: number }

export interface State {
  /** the document the views show: with `compare`, the active side */
  doc: TraceDoc | null
  /** both traces of a comparison (`-compare`); null for a single trace */
  compare: CompareData | null
  side: Side
  loading: boolean
  error: string | null
  view: View
  selection: Selection
  window: TimeWindow | null
  /** the lane block whose interval is the window, set by a click in the Overview lanes; only meaningful while the window equals it (`activeBlock`) */
  block: LaneBlock | null
  /** the Overview lanes' zoom stack: the last entry is the range they show (padded, see `zoomedAxis`), `[]` the whole axis; visual only, not a filter */
  lanesZoom: TimeWindow[]
  /** the Timeline's lanes: a lane per statement or per session (a set with more than one session) */
  timelineBy: 'statement' | 'session' | 'lock' | 'cursor'
  contexts: Set<ID> | null // explicit context selection (Sessions view); null = all
  /** input files whose traces the views show (Files panel); null = all. The server filter is `scopeOf(state).contexts`. */
  files: Set<number> | null
  /** the Files panel is open (null = the default: open for a document of several files) */
  filesOpen: boolean | null
  /**
   * The event filter: the views count only the calls one of these wait events happened in, whole, and the events' own waits
   * (`data/eventkeep.ts`); null = no filter (never an empty set).
   */
  events: Set<ID> | null
  includeIdle: boolean
  /** the think time that separates two user experiences of a session (data/experiences.ts), µs */
  thinkUs: number
  inclusive: boolean // call statistics: inclusive of recursive children (true) or self (false)
  /** the Statements list's filter text, hide-SYS switch and ranking */
  stmtList: StmtListState
  /** unsaved note text by `<kind>:<target>` (`NoteEditor`'s `draftKey`); memory only, gone with the tab (the store) and cleared by save, cancel and delete */
  noteDrafts: Record<string, string>
  /** Types marked in SQL detail's Database calls table; null = all. */
  statementCallTypes: Set<KindGroup> | null
  theme: 'auto' | 'light' | 'dark'
  /** `mtkprof serve` is answering GET /api/lines (the standalone HTML has no server). */
  linesAvailable: boolean
  /** Raw trace line viewer: `target` is highlighted, `center` is the middle of the page shown. */
  lineViewer: { target: number; center: number; file: number } | null
  /** the engine / `serve -spill` answers the Lines view's endpoints (api/at probed once) */
  linesApi: boolean
  /** where "show in trace" (`LineRef`) opens: the bottom drawer, or (desktop shell) the Lines tab */
  lineRefTarget: 'drawer' | 'view'
  linesView: LinesView
  bookmarks: Bookmark[]
  /** the 10053 view: a request to open this dump (and line of the file); a new `seq` is a new request. The view takes it when it mounts or sees it change (`OptTab`) */
  optGo: OptGo | null
  /** the 10053 view: the dump open (the one the user chose last; part of the URL state) */
  optDump: number
  /** the dump reader: a request to go to this node and/or line of the file; a new `seq` is a new request. The view takes it when it mounts or sees it change (`DiagTab`) */
  dumpGo: DumpGo | null
  /** notes on statements, executions and time windows (lines: `bookmarks`); kept for the page lifetime unless a shell persists them */
  annotations: Annotation[]
  /** show the add-note affordances (the desktop shell persists the notes) */
  annotationsEnabled: boolean
  /** the pinned and coloured statements (data/marks.ts), by statement ref; the desktop shell persists them with the notes, the CLI's page per trace path */
  marks: StmtMark[]
  /** show the Pivot view's "Saved" menu (the desktop shell provides `Session.library`) */
  libraryEnabled: boolean
  pivot: PivotState
  /** the I/O map's filter (view id `blocks`): only this statement's / event's block I/O (null = all); set by the links into it (`showBlocks`) */
  blocks: { stmt: ID | null; event: ID | null }
  /** the I/O map's zoom stack: the last entry is what it shows, `[]` the whole scope; the view's own, not a filter of the other views */
  ioZoom: IOZoom[]
  /** the Import names dialog is open (views/RefImport.tsx; the shell mounts `RefImportHost`); it stays open across `swapDoc`, the reload an import causes */
  refImport: boolean
  /** counts the documents shown: `swapDoc` (a live session's next snapshot) increments it; views holding server answers outside `useSourceQuery` refetch on a change */
  rev: number
  /** null unless the document is a live session's */
  live: LiveStatus | null
  /** the cursor ledger's filter (the Timeline's `by cursor`): only this statement's lives (null = all); set by the links into it (`showLedger`) */
  ledgerStmt: ID | null
  /** the statement inspector: a request to show a plan dump as Row flow; the plan sections take it when they are on screen (`Plans`) */
  planGo: PlanGo | null
  /** counts the requests to show a statement (`selectStmt`, `openStmtOn`, `openPlanFlow`): the Statements view leaves its object map for the list when it grows */
  stmtAsk: number
}

const initial: State = {
  doc: null, compare: null, side: 'a', loading: true, error: null, view: 'overview',
  selection: { stmt: null, event: null, call: null, exec: null },
  window: null, block: null, lanesZoom: [], timelineBy: 'statement', contexts: null, files: null, filesOpen: null, events: null, includeIdle: true, thinkUs: DEFAULT_THINK_US, inclusive: false, stmtList: { q: '', hideSys: false, sort: 'resp' }, noteDrafts: {}, theme: 'auto',
  statementCallTypes: null,
  linesAvailable: false, lineViewer: null,
  linesApi: false, lineRefTarget: 'drawer', linesView: { file: 0, line: 1, seq: 0 }, bookmarks: [], optGo: null, optDump: 0, dumpGo: null,
  annotations: [], annotationsEnabled: false, marks: [], libraryEnabled: false,
  pivot: { fact: 'calls', by: ['stmt'], sort: { calls: 'e', waits: 'ela' }, limit: 1000, stmt: null, event: null, notice: null },
  blocks: { stmt: null, event: null },
  ioZoom: [],
  refImport: false,
  rev: 0, live: null,
  ledgerStmt: null,
  planGo: null,
  stmtAsk: 0,
}

/** The statement of the other side that matches `stmt` of side `from` (via the Go diff), else null. */
function counterpart(c: CompareData, from: Side, stmt: ID | null): ID | null {
  if (stmt === null) return null
  const to: Side = from === 'a' ? 'b' : 'a'
  for (const d of c.diff.statements) if (d[from]?.id === stmt) return d[to]?.id ?? null
  return null
}

/** The event filter carried to another trace: the events of the same names (null when it has none of them). */
function eventsOn(from: TraceDoc | null, to: TraceDoc, events: ReadonlySet<ID> | null): Set<ID> | null {
  if (!from || !events) return null
  const names = new Set([...events].map((e) => from.events[e]?.name))
  const out = new Set(to.events.filter((e) => names.has(e.name)).map((e) => e.id))
  return out.size ? out : null
}

export type Actions = ReturnType<typeof makeActions>
export interface Store {
  getState(): State
  setState(patch: Partial<State> | ((s: State) => Partial<State>)): void
  subscribe(l: () => void): () => void
  /** Opens a loaded document (a comparison starts on side A). */
  setLoaded(l: { doc: TraceDoc; compare: CompareData | null }): void
  /** Replaces the document by a newer one of the same trace (a live session's next snapshot): the view, scope, selection and line positions stay where their ids still exist (`carryOver`); `rev` increments. */
  swapDoc(l: { doc: TraceDoc; compare: CompareData | null }): void
  /** The Pivot view's configuration with stable keys (to save it). */
  /** `clock`: also record the window as wall-clock times (applies by time of day to another trace); `files`: also the Files panel's selection, by file name */
  getPivotConfig(opts?: { clock?: boolean; files?: boolean }): PivotConfig
  /** Shows a saved configuration in the Pivot view; returns the parts the document does not have (also shown as a notice). */
  applyPivotConfig(cfg: PivotConfig): { dropped: string[] }
  actions: Actions
}

/** One store per open trace: the standalone app creates one, the desktop shell one per session tab. */
export function createStore(): Store {
  let state: State = initial
  const listeners = new Set<() => void>()
  const getState = () => state
  const setState: Store['setState'] = (patch) => {
    const p = typeof patch === 'function' ? patch(state) : patch
    state = { ...state, ...p }
    for (const l of listeners) l()
  }
  const subscribe: Store['subscribe'] = (l) => { listeners.add(l); return () => listeners.delete(l) }
  const setLoaded: Store['setLoaded'] = (l) => {
    setState({ doc: l.doc, compare: l.compare, side: 'a', view: startView(l.doc), optGo: null, optDump: 0, dumpGo: null, files: null, events: null, block: null, lanesZoom: [], ioZoom: [], refImport: false, statementCallTypes: null, stmtList: initial.stmtList, noteDrafts: {}, loading: false, error: null, bookmarks: [], annotations: [], marks: [], linesView: { file: 0, line: 1, seq: 0 }, rev: state.rev + 1 })
  }
  const swapDoc: Store['swapDoc'] = (l) => {
    setState((s) => ({ ...carryOver(s, l.doc), compare: l.compare, rev: s.rev + 1, loading: false, error: null }))
  }
  const getPivotConfig = (opts?: { clock?: boolean; files?: boolean }) => pivotConfigOf(state, opts)
  const applyPivotConfig = (cfg: PivotConfig) => {
    if (!state.doc) return { dropped: ['no document'] }
    const r = resolvePivotConfig(state.doc, cfg, state.pivot, state.files)
    setState(r.patch)
    return { dropped: r.dropped }
  }
  return { getState, setState, subscribe, setLoaded, swapDoc, getPivotConfig, applyPivotConfig, actions: makeActions(setState) }
}

/**
 * What of `s` still applies to `doc`, a newer document of the same trace (ids of statements, events, cursors, contexts and
 * files are stable from one snapshot to the next; a later one only adds): ids the document does not have are dropped,
 * everything else (sets included) keeps its identity, so nothing is recomputed for nothing.
 */
export function carryOver(s: State, doc: TraceDoc): Pick<State, 'view' | 'optDump' | 'doc' | 'selection' | 'block' | 'contexts' | 'files' | 'events' | 'pivot' | 'blocks' | 'lineViewer' | 'linesView'> {
  const nStmts = doc.statements.length, nEvents = doc.events.length, nFiles = fileCount(doc)
  const id = (v: ID | null, n: number): ID | null => (v !== null && v >= 0 && v < n ? v : null)
  const subset = <T extends number>(set: Set<T> | null, n: number): Set<T> | null => {
    if (!set) return null
    for (const v of set) if (v < 0 || v >= n) return new Set([...set].filter((x) => x >= 0 && x < n))
    return set
  }
  const sel = s.selection
  const selection: Selection = {
    stmt: id(sel.stmt, nStmts), event: id(sel.event, nEvents), call: sel.call,
    exec: sel.exec && sel.exec.cursor >= 0 && sel.exec.cursor < doc.cursors.length ? sel.exec : null,
  }
  const same = selection.stmt === sel.stmt && selection.event === sel.event && selection.exec === sel.exec
  const pv = s.pivot
  const pivot = id(pv.stmt, nStmts) === pv.stmt && id(pv.event, nEvents) === pv.event ? pv : { ...pv, stmt: id(pv.stmt, nStmts), event: id(pv.event, nEvents) }
  return {
    doc,
    // a newer document of the same trace is of the same kind; if it is not, the view of the other kind does not carry over
    view: viewFits(doc, s.view) ? s.view : startView(doc),
    optDump: doc.opt ? Math.min(s.optDump, Math.max(0, doc.opt.file.dumps.length - 1)) : 0,
    selection: same ? sel : selection,
    block: s.block && id(s.block.stmt, nStmts) !== null ? s.block : null,
    contexts: subset(s.contexts, doc.contexts.length),
    files: subset(s.files, nFiles),
    events: subset(s.events, nEvents),
    pivot,
    blocks: id(s.blocks.stmt, nStmts) === s.blocks.stmt && id(s.blocks.event, nEvents) === s.blocks.event ? s.blocks : { stmt: id(s.blocks.stmt, nStmts), event: id(s.blocks.event, nEvents) },
    lineViewer: s.lineViewer && s.lineViewer.file < nFiles ? s.lineViewer : null,
    linesView: s.linesView.file < nFiles ? s.linesView : { file: 0, line: 1, seq: s.linesView.seq + 1 },
  }
}

function makeActions(setState: Store['setState']) {
  return {
    /** Show a view; one the document cannot have (`opt` on a 10046 trace, a 10046 view on a 10053 file) is ignored, so it is never the remembered view of the other kind. */
    setView(view: View) { setState((s) => (viewFits(s.doc, view) ? { view } : {})) },
    /** The Timeline's lanes: per statement or per session. */
    setTimelineBy(by: State['timelineBy']) { setState({ timelineBy: by }) },
    /** Open the 10053 view at a dump (and a line of the file); the view takes the request when it is on screen. */
    openOpt(dump: number, line?: number) { setState((s) => ({ view: 'opt', optGo: { dump, ...(line ? { line } : null), seq: (s.optGo?.seq ?? 0) + 1 }, optDump: dump })) },
    /** Open the dump reader at a node and/or a line of the file; the view takes the request when it is on screen. */
    openDump(go: { node?: string; line?: number }) { setState((s) => ({ view: 'dump', dumpGo: { ...go, seq: (s.dumpGo?.seq ?? 0) + 1 } })) },
    /** The dump the 10053 view shows changed. */
    setOptDump(optDump: number) { setState((s) => (s.optDump === optDump ? {} : { optDump })) },
    /** Select a statement; selecting one opens it in the Statements workbench. */
    selectStmt(stmt: ID | null) { setState((s) => ({ view: stmt === null ? s.view : 'statements', stmtAsk: s.stmtAsk + (stmt === null ? 0 : 1), selection: { ...s.selection, stmt, event: stmt === null ? s.selection.event : null, call: null, exec: null } })) },
    /** Select a statement without leaving the current view (list navigation inside the workbench). */
    pickStmt(stmt: ID) { setState((s) => ({ selection: { ...s.selection, stmt, event: null, call: null, exec: null } })) },
    selectEvent(event: ID | null) { setState((s) => ({ selection: { ...s.selection, event } })) }, // keeps the statement: the Statements view re-picks one when it is null, which closed the inspector at once
    selectExec(exec: Selection['exec']) { setState((s) => ({ selection: { ...s.selection, exec } })) },
    /** Switch the document the views show between the two traces of a comparison; the selected statement follows by sql_id. */
    setSide(side: Side) {
      setState((s) => {
        if (!s.compare || s.side === side) return {}
        return { side, doc: s.compare[side], events: eventsOn(s.doc, s.compare[side], s.events), window: null, block: null, lanesZoom: [], ioZoom: [], contexts: null, files: null, lineViewer: null, bookmarks: [], blocks: { stmt: null, event: null }, selection: { stmt: counterpart(s.compare, s.side, s.selection.stmt), event: null, call: null, exec: null }, ledgerStmt: null }
      })
    },
    /** Open a statement of side `side` in the Statements workbench. */
    openStmtOn(side: Side, stmt: ID) {
      setState((s) => {
        if (!s.compare) return { view: 'statements', stmtAsk: s.stmtAsk + 1, block: null, selection: { stmt, event: null, call: null, exec: null } }
        return { side, stmtAsk: s.stmtAsk + 1, doc: s.compare[side], events: eventsOn(s.doc, s.compare[side], s.events), view: 'statements', blocks: { stmt: null, event: null }, ioZoom: [], window: null, block: null, lanesZoom: [], contexts: null, files: null, lineViewer: null, selection: { stmt, event: null, call: null, exec: null }, ledgerStmt: null }
      })
    },
    /** Open the I/O map (view `blocks`) showing only this statement's and/or event's block I/O (neither: all of it), unzoomed. */
    showBlocks(f: { stmt?: ID | null; event?: ID | null } = {}) { setState({ view: 'blocks', blocks: { stmt: f.stmt ?? null, event: f.event ?? null }, ioZoom: [] }) },
    /** Change the I/O map's filter without navigating (the zoom stays). */
    setBlocks(patch: Partial<State['blocks']>) { setState((s) => ({ blocks: { ...s.blocks, ...patch } })) },
    /**
     * Set or clear the time window; the I/O map's zoom (inside the old window) goes with it. Its ends are whole µs (start
     * down, end up): a drag gives fractions, tims are integers, and the engine is asked with whole numbers, so a document's
     * own facts and the engine behind it select the same rows.
     */
    setWindow(window: TimeWindow | null) { setState({ window: window && { startTim: Math.floor(window.startTim), endTim: Math.ceil(window.endTim) }, block: null, ioZoom: [] }) },
    /** Select a lane block of the Overview: its interval becomes the window and its statement the selection (no navigation). */
    pickBlock(stmt: ID, startTim: number, endTim: number) {
      setState((s) => ({ window: { startTim, endTim }, block: { stmt, startTim, endTim }, ioZoom: [], selection: { ...s.selection, stmt, event: null, call: null, exec: null } }))
    },
    /** Zoom the I/O map: `z` pushed on its stack, or (`replace`: a pan, a wheel step) put in place of the top entry. The entry on top again changes nothing. */
    zoomIO(z: IOZoom, replace = false) {
      setState((s) => {
        const top = s.ioZoom[s.ioZoom.length - 1]
        if (top && sameIOZoom(top, z)) return {}
        return { ioZoom: replace && top ? [...s.ioZoom.slice(0, -1), z] : [...s.ioZoom, z] }
      })
    },
    /** Back to the I/O map's previous zoom (or the whole scope). */
    zoomOutIO() { setState((s) => (s.ioZoom.length ? { ioZoom: s.ioZoom.slice(0, -1) } : {})) },
    /** The I/O map shows the whole scope again. */
    resetIOZoom() { setState((s) => (s.ioZoom.length ? { ioZoom: [] } : {})) },
    /** Opens the Import names dialog (names for obj#, file#, user ids from the names script's pasted output). */
    openRefImport() { setState({ refImport: true }) },
    closeRefImport() { setState({ refImport: false }) },
    /** Zoom the Overview lanes to `w` (pushed on the zoom stack; the range on top again changes nothing). */
    zoomLanes(w: TimeWindow) {
      setState((s) => {
        const top = s.lanesZoom[s.lanesZoom.length - 1]
        return top && top.startTim === w.startTim && top.endTim === w.endTim ? {} : { lanesZoom: [...s.lanesZoom, { startTim: w.startTim, endTim: w.endTim }] }
      })
    },
    /** Back to the previous zoom of the Overview lanes (or the whole axis). */
    zoomOutLanes() { setState((s) => (s.lanesZoom.length ? { lanesZoom: s.lanesZoom.slice(0, -1) } : {})) },
    /** The Overview lanes show the whole axis again. */
    resetLanesZoom() { setState((s) => (s.lanesZoom.length ? { lanesZoom: [] } : {})) },
    setContexts(contexts: Set<ID> | null) { setState({ contexts }) },
    /** The threshold of the user experiences (think time, µs). */
    setThink(thinkUs: number) { setState({ thinkUs: Math.max(1, Math.round(thinkUs)) }) },
    /** Scope the app to a user experience: its span becomes the window, its session's contexts the selection (all: none). */
    pickExperience(startTim: number, endTim: number, contexts: readonly ID[]) {
      setState((s) => {
        const all = !!s.doc && contexts.length >= s.doc.contexts.length
        return { window: { startTim, endTim }, block: null, ioZoom: [], contexts: all ? null : new Set(contexts) }
      })
    },
    setStatementCallTypes(types: Set<KindGroup> | null) { setState({ statementCallTypes: types?.size ? new Set(types) : null }) },
    toggleStatementCallType(kind: KindGroup) {
      setState((s) => {
        const types = new Set(s.statementCallTypes ?? [])
        if (types.has(kind)) types.delete(kind)
        else types.add(kind)
        return { statementCallTypes: types.size ? types : null }
      })
    },
    setFilesOpen(filesOpen: boolean) { setState({ filesOpen }) },
    /**
     * Show only the traces of these input files (null = all; a set holding every file is the same as null). A context selection
     * outside the files is dropped. An empty set shows nothing.
     */
    setFiles(files: Set<number> | null) {
      setState((s) => {
        const f = normalizeFiles(s.doc, files)
        return { files: f, contexts: contextsWithin(s.doc, s.contexts, f) }
      })
    },
    /** The event filter: only these wait events, with the calls they happened in (null or an empty set: no filter). The I/O map's zoom goes with it. */
    setEvents(events: ReadonlySet<ID> | null) { setState({ events: events?.size ? new Set(events) : null, ioZoom: [] }) },
    /** Add a wait event to the event filter, or take it out. */
    toggleEvent(event: ID) {
      setState((s) => {
        const next = new Set(s.events)
        if (!next.delete(event)) next.add(event)
        return { events: next.size ? next : null, ioZoom: [] }
      })
    },
    toggleIdle() { setState((s) => ({ includeIdle: !s.includeIdle })) },
    setInclusive(inclusive: boolean) { setState({ inclusive }) },
    /** Changes the Statements list's controls (a patch of `stmtList`; a patch that changes nothing keeps the state). */
    setStmtList(patch: Partial<StmtListState>) {
      setState((s) => {
        const next = { ...s.stmtList, ...patch }
        return next.q === s.stmtList.q && next.hideSys === s.stmtList.hideSys && next.sort === s.stmtList.sort ? {} : { stmtList: next }
      })
    },
    /** Keeps the unsaved text of the note editor `key` (`<kind>:<target>`); `null` forgets it (saved, cancelled or deleted). */
    setNoteDraft(key: string, text: string | null) {
      setState((s) => {
        if (text === null) {
          if (!(key in s.noteDrafts)) return {}
          const { [key]: _gone, ...rest } = s.noteDrafts
          return { noteDrafts: rest }
        }
        return s.noteDrafts[key] === text ? {} : { noteDrafts: { ...s.noteDrafts, [key]: text } }
      })
    },
    openLines(line: number, file = 0) { setState({ lineViewer: { target: line, center: line, file } }) },
    pageLines(center: number) { setState((s) => (s.lineViewer ? { lineViewer: { ...s.lineViewer, center: Math.max(1, center) } } : {})) },
    closeLines() { setState({ lineViewer: null }) },
    /** Open the Lines view at a line of an input file (the object there is resolved and highlighted by the view; it also becomes the selection unless `keepSelection`). */
    openLinesAt(file: number, line: number, opts?: { keepSelection?: boolean }) {
      setState((s) => ({ view: 'lines', lineViewer: null, linesView: { file, line: Math.max(1, line), seq: s.linesView.seq + 1, ...(opts?.keepSelection ? { keep: true } : {}) } }))
    },
    /** The line selected in the Lines view (no scrolling). */
    setLinesLine(file: number, line: number) { setState((s) => ({ linesView: { file, line, seq: s.linesView.seq } })) },
    /** Add a bookmark (or relabel the one on that line). */
    addBookmark(file: number, line: number, label: string) {
      setState((s) => {
        const old = s.bookmarks.find((b) => b.file === file && b.line === line)
        const b: Bookmark = old?.note ? { ...old, label } : { file, line, label }
        return { bookmarks: [...s.bookmarks.filter((x) => x !== old), b].sort((a, b) => a.file - b.file || a.line - b.line) }
      })
    },
    /** Set the note of a line's bookmark (bookmarking the line with `label` if it is not); an empty note removes the note, not the bookmark. */
    setBookmarkNote(file: number, line: number, note: string, label = '') {
      setState((s) => {
        const old = s.bookmarks.find((b) => b.file === file && b.line === line)
        const b: Bookmark = { file, line, label: old?.label ?? label, updated: Date.now() }
        if (note) b.note = note
        return { bookmarks: [...s.bookmarks.filter((x) => x !== old), b].sort((a, b) => a.file - b.file || a.line - b.line) }
      })
    },
    removeBookmark(file: number, line: number) { setState((s) => ({ bookmarks: s.bookmarks.filter((b) => b.file !== file || b.line !== line) })) },
    setBookmarks(bookmarks: Bookmark[]) { setState({ bookmarks }) },
    setAnnotations(annotations: Annotation[]) { setState({ annotations }) },
    /** Add a note (an existing id is replaced). */
    addAnnotation(a: Annotation) { setState((s) => ({ annotations: [...s.annotations.filter((x) => x.id !== a.id), a] })) },
    /** Edit a note; `updated` becomes now. */
    updateAnnotation(id: string, patch: Partial<Omit<Annotation, 'id' | 'kind' | 'created'>>) {
      setState((s) => ({ annotations: s.annotations.map((a) => (a.id === id ? { ...a, ...patch, updated: Math.max(Date.now(), a.updated + 1) } : a)) }))
    },
    removeAnnotation(id: string) { setState((s) => ({ annotations: s.annotations.filter((a) => a.id !== id) })) },
    setMarks(marks: StmtMark[]) { setState({ marks }) },
    /** Pin a statement to the top of the Statements list (`on` omitted: toggle); pinned without a colour, it takes the next free one. */
    pinStmt(ref: StmtRef, on?: boolean) { setState((s) => ({ marks: pinMark(s.marks, ref, on ?? !markOf(s.marks, ref)?.pinned) })) },
    /** Give a statement a colour, or (null) take it away. */
    colorStmt(ref: StmtRef, color: MarkColor | null) { setState((s) => (markOf(s.marks, ref)?.color === (color ?? undefined) ? {} : { marks: patchMark(s.marks, ref, { color: color ?? undefined }) })) },
    /** The next (`dir` -1: previous) colour of the palette for a statement, through none; a statement without one takes the next free one first. */
    cycleStmtColor(ref: StmtRef, dir: 1 | -1 = 1) {
      setState((s) => {
        const cur = markOf(s.marks, ref)?.color
        return { marks: patchMark(s.marks, ref, { color: !cur && dir === 1 ? nextColor(s.marks) : cycleColor(cur, dir) }) }
      })
    },
    /** Pause or resume a live session's updates (`followLive` watches the flag). */
    setLivePaused(paused: boolean) { setState((s) => (s.live ? { live: { ...s.live, paused } } : {})) },
    /** Change the Pivot view's configuration (clears an applied configuration's notice). */
    setPivot(patch: Partial<PivotState>) { setState((s) => ({ pivot: { ...s.pivot, notice: null, ...patch } })) },
    setTheme(theme: State['theme']) {
      setState({ theme })
      const root = document.documentElement
      if (theme === 'auto') root.removeAttribute('data-theme'); else root.setAttribute('data-theme', theme)
    },
    /** Open the Timeline's cursor ledger (`by cursor`), showing only this statement's lives (none: all of them). */
    showLedger(stmt: ID | null = null) { setState({ view: 'timeline', timelineBy: 'cursor', ledgerStmt: stmt }) },
    /** Change the cursor ledger's statement filter without navigating. */
    setLedgerStmt(stmt: ID | null) { setState({ ledgerStmt: stmt }) },
    /** Open a statement in the Statements workbench with its plan dump `plan` as Row flow (the object map's links). */
    openPlanFlow(stmt: ID, plan: ID) { setState((s) => ({ view: 'statements', selection: { ...s.selection, stmt, event: null, call: null, exec: null }, planGo: { stmt, plan, seq: (s.planGo?.seq ?? 0) + 1 }, stmtAsk: s.stmtAsk + 1 })) },
  }
}

/** The picked lane block while the window is still exactly its interval, else null (a dragged or cleared window drops it). */
export function activeBlock(s: Pick<State, 'window' | 'block'>): LaneBlock | null {
  const b = s.block, w = s.window
  return b && w && w.startTim === b.startTim && w.endTim === b.endTim ? b : null
}

/**
 * What narrows the fact rows: the time window, the session contexts, the event filter and (waits) the idle toggle. `contexts` is the effective
 * context filter (explicit selection and the contexts of the selected `files`, see `effectiveContexts`), so every consumer
 * that filters or queries by contexts follows the file selection; `files` is carried for the views that show it.
 */
export interface Scope { window: TimeWindow | null; files: Set<number> | null; contexts: Set<ID> | null; events: ReadonlySet<ID> | null; includeIdle: boolean }

let lastEffective: { doc: TraceDoc | null; files: Set<number> | null; contexts: Set<ID> | null; out: Set<ID> | null } | null = null

export function scopeOf(s: Pick<State, 'doc' | 'window' | 'files' | 'contexts' | 'events' | 'includeIdle'>): Scope {
  // memoised on identity: the same state gives the same Set (views key effects on it)
  const m = lastEffective
  let contexts: Set<ID> | null
  if (m && m.doc === s.doc && m.files === s.files && m.contexts === s.contexts) contexts = m.out
  else {
    contexts = effectiveContexts(s.doc, s.files, s.contexts)
    lastEffective = { doc: s.doc, files: s.files, contexts: s.contexts, out: contexts }
  }
  return { window: s.window, files: s.files, contexts, events: s.events, includeIdle: s.includeIdle }
}

/** The scope narrows the fact rows to less than the whole trace (a time window, contexts: a selection of sessions or of files, or the event filter). */
export const scopeNarrows = (sc: Pick<Scope, 'window' | 'events'> & { contexts: ReadonlySet<ID> | null }): boolean => !!(sc.window || sc.contexts || sc.events)

/** Row predicate for the current filters (time window, contexts, events). */
export function callFilter(s: Pick<State, 'doc'> & Pick<Scope, 'window' | 'contexts' | 'events'>): ((i: number) => boolean) | undefined {
  const d = s.doc
  if (!d || !scopeNarrows(s)) return undefined
  const { tim, e, ctx } = d.calls
  const keep = s.events && eventKeep(d, s.events)
  const w = s.window, c = s.contexts
  return (i) => {
    if (keep && !keep.call(i)) return false
    if (w && (tim[i] - e[i] > w.endTim || tim[i] < w.startTim)) return false
    if (c && !c.has(ctx[i])) return false
    return true
  }
}

export function waitFilter(s: Pick<State, 'doc'> & Pick<Scope, 'window' | 'contexts' | 'events' | 'includeIdle'>): ((i: number) => boolean) | undefined {
  const d = s.doc
  if (!d || (!scopeNarrows(s) && s.includeIdle)) return undefined
  const { tim, ela, ctx, flags } = d.waits
  const keep = s.events && eventKeep(d, s.events)
  const w = s.window, c = s.contexts, idle = s.includeIdle
  return (i) => {
    if (!idle && flags[i] & 2) return false
    if (keep && !keep.wait(i)) return false
    if (w && (tim[i] - ela[i] > w.endTim || tim[i] < w.startTim)) return false
    if (c && !c.has(ctx[i])) return false
    return true
  }
}

/** Whether the Files panel is shown: the user's choice, else open for a document of several files (none for a single file). */
export function filesPanelOpen(s: Pick<State, 'doc' | 'filesOpen'>): boolean {
  return !!s.doc?.multiFile && !s.doc.opt && !s.doc.dump && (s.filesOpen ?? true)
}
