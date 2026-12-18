// The UI library shared by the standalone shell (src/app) and the desktop shell.
// Import styles separately: lib/styles/{fonts,tokens,base,app}.css.

// views
export { Overview } from './views/Overview'
export { Statements } from './views/Statements'
export { Waits } from './views/Waits'
export { BlockMap } from './views/BlockMap'
export { ImportNames, RefImportDialog, RefImportHost } from './views/RefImport'
export { Timeline } from './views/Timeline'
export { Sessions } from './views/Sessions'
export { Pivot } from './views/Pivot'
export { Compare } from './views/Compare'
export { EventDetail } from './views/EventDetail'
export { Findings } from './views/Findings'
export { Lines } from './views/Lines'
// the 10053 (optimizer trace) view and what it reads: a source of dumps and their text, bookmarks and notes, the link to a 10046 statement
export { OptView } from './views/opt/OptView'
export type { OptViewProps } from './views/opt/OptView'
export { OptTab } from './views/opt/OptTab'
export { OptMark } from './components/OptMark'
export { DumpMark, TraceMark } from './components/DumpMark'
// the dump reader (a diag session: `doc.dump`) and what it reads: a source of the file's facts, outline, readings and text
export { DiagView } from './views/diag/DiagView'
export type { DiagViewProps } from './views/diag/DiagView'
export { DiagTab } from './views/diag/DiagTab'
export { registerReading, readingView } from './views/diag/readings'
export type { ReadingProps, ReadingView } from './views/diag/readings'
export { OptLinksContext, useOptLinks } from './shell/optlinks'
export type { OptLinks, Opt10053Link, NoteAction } from './shell/optlinks'
export { PlanVizContext, usePlanVizTarget } from './shell/planviz'
export type { PlanVizShell } from './shell/planviz'
export { DEFAULT_PLAN_VIZ, BUILTIN_PLAN_VIZ_PATH, LINK_LIMITS, planVizUrlProblem, planVizKindLabel } from './data/planviz'
export type { PlanVizKind, PlanVizTarget } from './data/planviz'
export { firstLineNaming } from './data/diagmarks'
export type { DiagKey, DiagLink } from './data/diagmarks'
export { FilesPanel, FilesPane, FilesToggle } from './views/FilesPanel'

// components
export { FileStatus } from './components/FileStatus'
export { ResizeHandle } from './components/ResizeHandle'
export { PaneToggle } from './components/PaneToggle'
export { Minimap } from './components/Minimap'
export { LiveBadge } from './components/LiveBadge'
export { WindowBar } from './components/WindowBar'
export { ResponseMini, responseSummary, useScopeResponse, type ResponseSummary } from './components/ResponseMini'
export { FilterBar } from './components/FilterBar'
// a toolbar button with a popover (the statement picker's; the desktop's Cut view picks its statement in one)
export { ToolbarMenu } from './components/ToolbarMenu'

// the shell both front ends share (the standalone's src/app and the desktop's session shell): the view table and its
// tabs and chords, the side panes, the Esc chain, the details pane, the URL hash, the views' error boundary
export { baseViews, shownViews, currentView, is10046, type SessionViewDef } from './shell/views'
export { ViewTabs } from './shell/ViewTabs'
export { viewKeyOf, viewOfKey, viewKeyLabel, viewKeyAria, digitOf, inTextField, useViewKeys } from './shell/viewKeys'
export type { KeyLike, ViewKeyAction } from './shell/viewKeys'
export { isMac, macPlatform } from './shell/platform'
export { setFileHost, type FileHost } from './shell/files'
export { showsInspector, filesDefaultOpen, FilesChoices, filesChoicesOf } from './shell/viewPanes'
export { MIN_VIEW_REM, filesNeedRoom, lengthVar, markFilesFolded, filesFolded, shellFilesWrite, inShellFilesWrite } from './shell/filesRoom'
export { useShellPanes, useEscapeChain } from './shell/panes'
export type { ShellPanes, ShellPanesInput } from './shell/panes'
export { Inspector } from './shell/Inspector'
export { hashOf, apply, unresolved, startUrlSync } from './shell/urlstate'
export { ViewErrorBoundary, errorDetails } from './shell/ViewErrorBoundary'

// state: one store per open trace, provided through the context
export { createStore, carryOver, scopeOf, scopeNarrows, callFilter, waitFilter, filesPanelOpen, activeBlock } from './state/store'
export type { Store, Actions, State, View, Side, Selection, TimeWindow, LaneBlock, Scope, Bookmark, LinesView, PivotState, LiveStatus, OptGo } from './state/store'
export {
  SessionContext, SessionProvider, createSession, useSession, useStore, useStoreApi, useActions, useClient, useLibrary,
} from './state/session'
export type { Session, PivotLibrary } from './state/session'
export { usePersisted } from './state/persist'

// data
export { createClient, joinUrl } from './data/client'
export { engineRefImporter, type RefImporter } from './data/refimport'
export type { ApiClient } from './data/client'
export { TraceDoc } from './data/doc'
export { fromRaw, loadInitial, loadFile } from './data/load'
// a live session: the document follows the server's snapshots (api/doc?rev= long poll)
export { followLive, LIVE_BACKOFF_MS } from './data/live'
export type { LiveFollow, LiveOptions } from './data/live'
export type { Loaded, CompareData, Source } from './data/load'
export { probeLines, fetchLines, LINES_PAGE } from './data/lines'
export type { LinePage } from './data/lines'
// the Lines view's endpoints (api/lines?annot=1, lines/at, at, search)
export { probeLinesApi, fetchLinesAnnot, lineAt, objectsAt, search, parseJump, ANNOT_PAGE } from './data/lines'
export type { LineKind, AnnotPage, AtObjects, SearchQuery, SearchHit, SearchEnd } from './data/lines'
// the global filters in force, as the chips of the filter row
export { activeFilters } from './data/filters'
export type { ActiveFilter, FilterKind, FilterState } from './data/filters'
// a time window as lines of the input files
export { windowFiles, windowLineRange, windowStartLine, fileInWindow } from './data/windowlines'
export type { LineRange } from './data/windowlines'
export { PageCache } from './data/linecache'
// the bottom drawer with the raw trace lines around a line (both shells mount it)
export { LineDrawer } from './components/LineDrawer'
// the Overview lanes' zoomed axis
export { zoomedAxis } from './data/scale'
export { sourceOf, attachRemote, LocalSource, RemoteSource, useSourceQuery } from './data/source'
export type { DataSource, QueryState, StmtMarks } from './data/source'
export { traceSegmentsFrom } from './data/derive'
export { responseOf, scopeResponse, type ScopeResponse } from './data/response'
export { ctxKey, fileHeading, selectionInfo, effectiveContexts, contextsWithin, contextsOfFiles, fileTree, normalizeFiles, formatFilesParam, parseFilesParam } from './data/fileset'
export { scopeKey, stmtInScope, useScopedStatements, waitScopeKey } from './data/scopedstmts'
// the statement picker's rows and filter (the Lines view's picker; the desktop's Cut view filters the whole trace with them)
export { flatten, filterRows, sqlCut, type PickRow, type SqlCut } from './data/stmtpick'
export type { ScopedStatements } from './data/scopedstmts'
export { fmtInt, fmtCompact, fmtDur, fmtSecs, fmtMs, fmtPct, fmtBytes, fmtWall, fmtTz, preview, oraErr } from './data/format'
export type * from './data/types'
// the 10053 reader's data: the model's TypeScript twin, the source interface and an in-memory source (tests, the standalone report)
export { memoryOptSource, storeAnnotations, completeText, sparseText, splitLines, normalizeDump } from './data/opt'
export type { OptSource, OptText, OptFile, OptDump, OptDumpInfo, OptNode, OptAnnotations, Opt10046Link, OptRange } from './data/opt'
// where the apps get the 10053 view's data (the document's digest, or the session's api/opt routes), and what a shell must know of a 10053 document
export { digestSource, httpSource, optSourceOf, attachOptClient } from './data/optsource'
export { isOptDoc, isDumpDoc, isReaderDoc, viewFits, startView, dumpOfLine, lineLabel, optFacts } from './data/optdoc'
export type { OptFacts } from './data/optdoc'
// where the dump reader gets its data (the document's digest, or the session's api/diag routes and api/lines), and the words that describe a diag file
export { memoryDiagSource, memoryText, NoReading } from './data/diag'
export type { DiagSource, DiagFile, DiagNode, DiagOutline, DiagReading, DiagSection, RawDump } from './data/diag'
export { diagSourceOf, digestDiagSource, httpDiagSource, attachDiagClient } from './data/diagsource'
export { describeFile, sectionCounts, sectionNoun, releaseOf } from './data/diagdoc'
// annotations (notes on statements, executions, windows, lines) and saved Pivot configurations
export {
  textHash, stmtRef, resolveStmt, resolveExec, stmtNote, execNotes, execKey, makeAnnotation, newAnnotationId, bookmarkToAnnotation, annotationToBookmark,
  mergeAnnotations, mergeBookmarks, annotationsFile, parseAnnotationsFile, annotationsMarkdown,
} from './data/annotations'
export type { Annotation, AnnotationKind, StmtRef, AnnotationsFile, MarkdownOptions } from './data/annotations'
// statement marks: pinned and coloured statements
export { MARK_COLORS, markColorLabel, markCss, markOf, mergeMarks, cleanMarks, docMarks, pinnedFirst } from './data/marks'
export type { MarkColor, StmtMark, DocMarks } from './data/marks'
export { persistMarksLocally, marksKey } from './state/marksPersist'
export { StmtMarkControls, MarkDot, PinIcon, useDocMarks } from './components/StmtMark'
export { pivotConfigOf, resolvePivotConfig, libraryFile, parseLibraryFile, mergeLibrary, describePivotConfig } from './data/pivotconfig'
export type { PivotConfig, ContextKey, SavedPivot, LibraryFile } from './data/pivotconfig'
export { NoteEditor, NoteBox } from './components/Note'
// a CSS color token (light-dark() included) resolved for a canvas
export { resolveVar } from './components/colors'
