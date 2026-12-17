// Mirrors the JSON document written by internal/report/doc.go (format 3).
import type { OptDump, OptFile } from './opt'
import type { RawDump } from './diag'

export type ID = number // -1 = none
export const NONE: ID = -1

export interface KV { key: string; value: string }

export interface FileInfo {
  path: string
  headers: KV[]
  traceFile: string
  version: string
  instance: string
  node: string
  machine: string
  systemName: string
  processPid: string
  continuedFrom?: string[]
  continuesIn?: string[]
  dumpSizeLimit?: number
  truncated: boolean
  files?: FileEntry[]
}

/** One input file of a trace set (a single-file trace has one entry). */
export interface FileEntry {
  idx: number
  path: string
  name: string
  size: number
  lines: number
  firstTim: number
  lastTim: number
  firstWallUs: number
  lastWallUs: number
  processPid: string
  instance: string
  traceFile: string
  px: boolean
  chain: number
  followed: boolean
  truncated?: boolean
  continuedFrom?: string[]
  continuesIn?: string[]
  /** what the file's prologue says (absent when it does not say, and in older documents): Oracle version, host, database name and id */
  version?: string
  node?: string
  dbName?: string
  dbId?: string
  /** its tim clock (`model.FileEntry.Clock`): files with one number were traced on one clock (one host, one boot) and their tim values compare; 0 the first file's (absent in older documents) */
  clock?: number
  /** the optimizer (10053) dumps found inside this file (an interleaved 10046 + 10053 trace); absent when it has none */
  dumps?: FileDump[]
  /** the diagnostic dump sections found in this file (heap dump, errorstack, process state, ...); absent when it has none */
  sections?: FileSection[]
}

/** One diagnostic dump section inside a trace file (model.SectionRange): its kind (heap, pga-summary, pga-detail, diagdump, procstate, sysstate, hang, deadlock, incident) and first and last line. */
export interface FileSection { kind: string; first: number; last: number; cut?: boolean }

/** One optimizer (10053) dump inside a 10046 trace file (model.DumpRange): its first and last line. */
export interface FileDump { first: number; last: number; sqlId?: string; cut?: boolean }

export interface Span {
  firstTim: number
  lastTim: number
  firstWallUs: number
  lastWallUs: number
  firstLine: number
  lastLine: number
}

export type StatementKind = 0 | 1 | 2 | 3 | 4 | 5 | 6
export const StmtKind = { sql: 0, unknown: 1, commit: 2, rollback: 3, lob: 4, rpc: 5, parseError: 6 } as const

export interface Statement {
  id: ID
  kind: StatementKind
  sqlId: string
  hashValue: number
  text: string
  len: number
  commandType: number
  commandName: string
  parsingUserId: number
  privilegeUserId: number
  minDepth: number
  firstLine: number
  cursors: ID[]
  /** DBMS_XPLAN text from a reference bundle (mtkprof -ref) */
  refPlan?: string
}

export interface Cursor {
  id: ID
  number: number
  statement: ID
  line: number
  depth: number
  tim: number
  address?: string
  planHash: number
  context: ID
  implicit: boolean
  assumed: boolean
  execs: number
  closed: boolean
}

export interface Context {
  id: ID
  line: number
  sessionId: string
  clientId: string
  service: string
  module: string
  action: string
  clientDriver: string
  containerId: string
  process: string
  fileIdx?: number
  /** PX slave trace; `parent` is then the coordinator's context (-1 = unattached) */
  px?: boolean
  parent?: ID
}

export interface Event {
  id: ID
  name: string
  class: string
  p1Name: string
  p2Name: string
  p3Name: string
  idle: boolean
}

export interface Plan {
  id: ID
  line: number
  cursor: ID
  statement: ID
  planHash: number
  first: number
  n: number
  xPlanMatched?: boolean
}

export interface PlanLine {
  plan: ID
  /** its trace line, in the file of the plan's `line` (a dump's lines need not be adjacent) */
  line: number
  id: number
  parentId: number
  pos: number
  depth: number
  obj: number
  op: string
  object: string
  rows: number
  starts: number
  cr: number
  pr: number
  pw: number
  timeUs: number
  cost: number
  size: number
  card: number
  hasStats: boolean
  access?: string
  filter?: string
  alias?: string
  qblock?: string
  eRows?: number
}

export interface Transaction {
  id: ID
  line: number
  rollback: number
  readOnly: number
  tim: number
  wallUs: number
  call: ID
  context: ID
}

export interface ErrorEvent {
  id: ID
  line: number
  cursor: ID
  statement: ID
  err: number
  tim: number
  wallUs: number
  parseError: boolean
  text?: string
  context: ID
}

export interface Marker {
  line: number
  kind: number
  text: string
  time: string
  hasTime: boolean
}

export interface Diagnostics {
  lines: number
  bytes: number
  unknownLines: number
  implicitCursors: number
  assumedCursors: number
  orphanCalls: number
  unattributedWaits: number
  timeAnchors: number
  lineKinds: Record<string, number>
  notes?: string[]
}

/** stats.minimap: bucket i covers tim [span.firstTim + i·bucketUs, +bucketUs) */
export interface Minimap {
  bucketUs: number
  cpu: number[]
  waits: Record<string, number[]>
}

export interface CallStats {
  count: number
  misses: number
  cpu: number
  elapsed: number
  disk: number
  query: number
  current: number
  rows: number
  waitUs: number
  idleUs: number
  selfCpu: number
  selfElapsed: number
  selfDisk: number
  selfQuery: number
  selfCurrent: number
}

export interface Link { statement: ID; calls: number; elapsed: number }

export interface StmtStats {
  id: ID
  parse: CallStats
  exec: CallStats
  fetch: CallStats
  close: CallStats
  other: CallStats
  total: CallStats
  allCalls: CallStats
  elapsed: number
  selfElapsed: number
  cpu: number
  selfCpu: number
  waitUs: number
  idleUs: number
  childUs: number
  executions: number
  hardParses: number
  cursors: number
  errors: number
  minDepth: number
  maxDepth: number
  topLevel: boolean
  firstWallUs: number
  lastWallUs: number
  firstTim: number
  lastTim: number
  /** work of attached PX slaves (not part of the figures above) */
  pxEla?: number
  pxCpu?: number
  pxSessions?: number
  parents: Link[] | null
  children: Link[] | null
  plans: ID[] | null
  planHashes: number[] | null
}

export interface ProfileRow {
  component: string
  kind: 'cpu' | 'wait' | 'idle' | 'unaccounted'
  class?: string
  us: number
  pct: number
  count: number
  avgUs: number
  minUs: number
  maxUs: number
}

export interface Profile {
  label: string
  totalUs: number
  cpuUs: number
  waitUs: number
  idleUs: number
  unaccountedUs: number
  rows: ProfileRow[]
  /** the whole set's response time (Σ session spans, = totalUs), its wall-clock span and sessions (`analyze.TraceProfile`; absent in older documents) */
  responseUs?: number
  wallUs?: number
  sessions?: number
}

export interface EventAgg {
  event: ID
  name: string
  class: string
  idle: boolean
  count: number
  us: number
  minUs: number
  maxUs: number
}

export interface Bucket {
  startUs: number
  calls: number
  cpuUs: number
  elaUs: number
  waitUs: number
  idleUs: number
  disk: number
  query: number
  rows: number
}

/** One rule hit (internal/analyze/findings.go). */
export type Severity = 'serious' | 'notable' | 'info'

export interface EvidenceRow {
  label: string
  value: string
  statement: ID // -1 when not about one statement
  cursor: ID
  execNo?: number
  call: ID
  line?: number
  us?: number
  /** the stretch of time the row is about (a co-stall), absent when none */
  fromTim?: number
  toTim?: number
}

export interface Finding {
  rule: string
  title: string
  severity: Severity
  summary: string
  statement: ID // -1 for trace-level findings
  impactUs: number
  evidence: EvidenceRow[]
  /** 'set': the finding is about the whole trace set and was not narrowed to the scope (api/findings, findings.ts) */
  scope?: 'set'
}

// d: 1 = the column holds differences to the previous row (format 3); integrate after reading
export interface ColumnDesc { t: 'f64' | 'i32' | 'u8'; off: number; n: number; d?: 1 }
export type RawColumn = number[] | ColumnDesc

export interface RawTable { n: number; blob?: string; [col: string]: unknown }

export interface RawFacts {
  packed: boolean
  calls: RawTable
  waits: RawTable
  bindSets: RawTable
  binds: RawTable & { type: string[]; value: string[]; typed?: string[] }
}

/** Names from a reference bundle (mtkprof -ref); the fact tables keep raw numbers. */
export interface RefObject { id: number; owner: string; name: string; subobject?: string; type?: string }
export interface RefFile { file: number; name: string; tablespace?: string; type?: string }
export interface RefUser { id: number; name: string }

/**
 * The document of a 10053 file (`opt`, absent for every other file; internal/report): the file's summary and, in a document made for a
 * client without a server (the standalone HTML), the digest: the dumps' models and the lines the report keeps, as runs of consecutive lines.
 */
export interface RawOpt {
  file: OptFile
  digest?: { dumps: OptDump[]; lines: OptDigestRun[] } | null
}
/** `text[i]` is line `from + i` of the file. */
export interface OptDigestRun { from: number; text: string[] }

export interface RawDocument {
  tool: string
  version: string
  generated: string
  format: number
  file: FileInfo
  span: Span
  statements: Statement[]
  cursors: Cursor[]
  contexts: Context[]
  events: Event[]
  plans: Plan[]
  planLines: PlanLine[]
  transactions: Transaction[]
  errors: ErrorEvent[]
  markers: Marker[]
  diag: Diagnostics
  unknown: { line: number; text: string }[] | null
  facts?: RawFacts
  /** a 10053 file: the document of an empty 10046 model plus this */
  opt?: RawOpt | null
  /** a diag session (the dump reader): the document of an empty 10046 model plus this (`file`, and in a document made for a client without a server, the digest) */
  dump?: RawDump | null
  planViz?: string
  /** the server that sent the document answers the /api/pivot, /api/timeline, ... queries (`serve -facts=false`) */
  slice?: boolean
  objects?: RefObject[] | null
  files?: RefFile[] | null
  users?: RefUser[] | null
  stats: {
    statements: StmtStats[]
    profile: Profile
    events: EventAgg[]
    timeline: Bucket[] | null
    bucketUs: number
    /** 1024-bucket overview of the whole span: CPU and wait µs per wait class (absent in older documents) */
    minimap?: Minimap
    findings?: Finding[] | null
    /** effective finding thresholds (analyze.Thresholds JSON keys); absent in older documents */
    findingsConfig?: Record<string, number> | null
    contexts?: ContextStats[] | null
    /** the co-stall rule's result (analyze.CoStalls; absent in older documents and without calls or waits) */
    stalls?: CoStalls | null
  }
}

/** analyze.CoStalls: sessions stalled together, per tim clock (the session lanes' strip, the co-stall finding). */
export interface CoStalls {
  windowMs: number
  share: number
  minSessions: number
  clocks: CoStallClock[]
}

export interface CoStallClock {
  clock: number
  /** tim of the first row of its sessions */
  firstTim: number
  sessions: number
  stalling: number
  rotations: number
  gate: number
  ran: number
  /** tims at which the number of sessions in a stalling stretch changes, and that number from there on */
  at: number[]
  n: number[]
  found: CoStall[]
}

export interface CoStall {
  from: number
  to: number
  sessions: number
  beaten: number
  reported: boolean
  stallUs: number
  causes: { event: ID; us: number }[]
}

/** analyze.ContextStats: activity of one session context (the SESSIONS numbers). */
export interface ContextStats {
  context: ID
  calls: number
  rows: number
  elapsed: number // Σ e of top-level calls
  cpu: number // Σ c of top-level calls
  waitUs: number // waits inside calls (idle-class ones included)
  idleUs: number // waits between calls (think time)
  firstTim: number
  lastTim: number
}

// Call kinds (trace.CallKind)
export const CallKind = {
  unknown: 0, parse: 1, exec: 2, fetch: 3, close: 4,
  lobRead: 5, lobWrite: 6, lobGetLen: 7, lobPgSize: 8, lobAppend: 9, lobTmpFre: 10,
  lobArrTmpFre: 11, lobArrRead: 12, lobArrWrite: 13, lobTrim: 14, lobOther: 15,
  rpcExec: 16, unmap: 17, xctend: 18,
} as const

export const callKindName: string[] = [
  'UNKNOWN', 'PARSE', 'EXEC', 'FETCH', 'CLOSE', 'LOBREAD', 'LOBWRITE', 'LOBGETLEN', 'LOBPGSIZE', 'LOBAPPEND',
  'LOBTMPFRE', 'LOBARRTMPFRE', 'LOBARRREAD', 'LOBARRWRITE', 'LOBTRIM', 'LOB', 'RPC EXEC', 'UNMAP', 'XCTEND',
]

// ---- comparison (internal/analyze/compare.go; the diff of `mtkprof ... -compare`) ----

export interface CmpMetric { key: string; label: string; unit: 'us' | 'count'; a: number; b: number; delta: number }
export interface CmpProfileRow { component: string; kind: string; class?: string; aUs: number; bUs: number; deltaUs: number; aPct: number; bPct: number }
export interface CmpStmtSide {
  id: ID; elapsed: number; selfElapsed: number; cpu: number; executions: number; perExecUs: number; parses: number; hardParses: number
  fetches: number; rows: number; disk: number; query: number; current: number; planHashes: number[]
}
export type CmpStatus = 'both' | 'onlyA' | 'onlyB'
export interface CmpStmt {
  key: string; sqlId: string; kind: StatementKind; text: string; status: CmpStatus
  a: CmpStmtSide | null; b: CmpStmtSide | null
  dElapsed: number; dPerExecUs: number; dExecutions: number; dCpu: number; dDisk: number; dQuery: number; dRows: number; planChanged: boolean
}
export interface CmpEvent { name: string; class: string; idle: boolean; a: { count: number; us: number }; b: { count: number; us: number }; deltaUs: number; dCount: number }
export interface CmpSide { path: string; traceFile: string; version: string; instance: string; spanUs: number; firstWallUs: number }
export interface Comparison {
  a: CmpSide; b: CmpSide
  totals: CmpMetric[]; classes: CmpMetric[]; profile: CmpProfileRow[]; statements: CmpStmt[]; events: CmpEvent[]
}

/** The document of `-compare`: both trace documents and the diff. */
export interface RawCompareDocument {
  tool: string
  version: string
  format: number
  compare: { a: RawDocument; b: RawDocument; diff: Comparison }
}
