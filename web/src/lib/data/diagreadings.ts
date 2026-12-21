// The computed readings of the dump reader (docs/PLAN-DIAG.md § The readings): the TypeScript twins of internal/diag/heap.go (the heap reading and the
// chunk lines of a selection), internal/diag/pga.go (the PGA summary and the PGA detail), internal/diag/stack.go (the call stack), internal/diag/procstate.go
// (the process state), internal/diag/sysstate.go (the system state), internal/diag/hang.go (the hang analysis), internal/diag/deadlock.go (the deadlock graph), internal/diag/px.go (the parallel execution trace), internal/diag/sga.go (the SGA memory summary, the error of a memory dump) and the
// digest's `readings` (internal/diag/digest.go).
//
// The Go files are the contract. A field may be added there, never renamed or removed, without changing this file in the same commit
// (data/diagreadings.test.ts compares the two). A line number is a 1-based position in the file. A size is `{ text, bytes }`: as the dump printed it,
// and in bytes.
import type { DiagReading } from './diag'

// ---- the heap reading (heap.go) ------------------------------------------------------------------------------------------------------------

/** What limits a heap reading: each flag that is set says how to read the numbers. */
export interface HeapFlags {
  /** the dump holds memory contents ("Dump of memory" blocks): skipped, and counted */
  contents?: { blocks: number; lines: number }
  /** the dump was taken inside a PDB and leaves out the chunks of other containers; the PDB id */
  pdbFiltered?: number
  /** "Heap has significant amount of free memory (N percent)": some extents only, no totals */
  sampled?: boolean
  sampledPercent?: number
  /** the header is followed by no extent */
  noExtents?: boolean
  /** the dump stops before its end */
  cut?: boolean
}

export type HeapCheckState = 'match' | 'differ' | 'none'

/** One comparison of a sum with a total the dump prints. */
export interface HeapCheck {
  /** heap, free, perm, reserved */
  name: string
  what: string
  state: HeapCheckState
  computed: number
  printed?: number
  line?: number
  /** computed - printed, for `differ` */
  diff?: number
  /** why a check could not be made (`none`) */
  reason?: string
}

export interface HeapVariant { type: string; chunks: number; bytes: number }
export interface HeapType { type: string; chunks: number; bytes: number; variants?: HeapVariant[] }
export interface HeapTypeShare { type: string; chunks: number; bytes: number }

export interface HeapComment {
  /** '' for the blank comment of a free chunk */
  comment: string
  types: HeapTypeShare[]
  chunks: number
  bytes: number
  /** the line of its first chunk */
  line: number
  /** how many distinct "^suffix" values the group holds; absent for a comment without one */
  suffixes?: number
}

/** What a bounded list leaves out, summed. */
export interface HeapOther { count: number; chunks: number; bytes: number }

export interface HeapBucket { n: number; size: number; chunks: number; bytes: number }
export interface HeapReserved { title: string; line: number; chunks: number; bytes: number; printed?: number; buckets: HeapBucket[] }
export interface HeapFreeLists { present: boolean; line?: number; chunks: number; bytes: number; printed?: number; buckets: HeapBucket[]; reserved?: HeapReserved[] }
export interface HeapPermanent { line: number; chunks: number; bytes: number; printed?: number }
export interface HeapUnpinned { line: number; bytes: number; rcr: number; trn: number }

export interface HeapSub {
  desc: string
  name: string
  /** the ds line's sz= (the sub-heap's own size); absent when the dump has no ds line for it */
  size?: number
  /** bytes of this heap's chunks that carry ds=<desc> */
  held: number
  chunks: number
  extents?: number
  line: number
  /** the node of its own dump, when the file holds it */
  node?: string
}

/** A line of the "N LARGEST SUB HEAPS" block. */
export interface HeapLargest { desc: string; name: string; size: number; line: number; node?: string }

/** A heap of the same dump run, in file order. */
export interface HeapRun { node: string; name: string; desc: string; parent?: string; depth?: number; size: number; from: number; to: number }

export interface HeapReading {
  kind: 'heap'
  node: string
  name: string
  desc: string
  parent?: string
  parentNode?: string
  depth?: number
  pdb?: number
  from: number
  to: number
  lines: number
  extents: number
  chunks: number
  bytes: number
  heapSize: number
  flags: HeapFlags
  checks: HeapCheck[]
  byType: HeapType[]
  byComment: HeapComment[]
  otherComments?: HeapOther
  comments: number
  freeLists: HeapFreeLists
  permanent?: HeapPermanent
  unpinned?: HeapUnpinned
  subheaps: HeapSub[]
  subheapsTotal: number
  otherSubheaps?: HeapOther
  largest: HeapLargest[]
  run: HeapRun[]
  runMore?: number
}

/** An answer of `api/diag/reading/lines`: the chunk lines of a selection, ascending. */
export interface HeapLines {
  node: string
  lines: number[]
  /** how many matching lines follow those listed */
  more: number
  /** when `more` > 0, the `after` of the next page */
  next?: number
  /** how many chunk lines match in all */
  total: number
}

/** What a heap reading's chunk lines are asked for: a comment group (`''` is the blank comment) and/or a type, after a line. */
export interface HeapLinesQuery { comment?: string; type?: string; after?: number }

// ---- the PGA readings (pga.go) ------------------------------------------------------------------------------------------------------------

/** A size as the dump prints it ("3429 KB", "3512312 bytes") and in bytes. */
export interface PGASize { text: string; bytes: number }

/** A row of the top uses, of the estimated uses, or of a pga_detail_dump. */
export interface PGAUse {
  line: number
  /** absent in a pga_detail_dump */
  percent?: number
  size: PGASize
  /** chunks, processes or heaps, per `unit` */
  count: number
  unit: string
  comment: string
  category?: string
  heap?: string
  ds?: string
  dsParent?: string
  /** estimated uses: the chunks of the line under the row */
  chunks?: number
}

export interface PGABlockRow { line: number; size: PGASize; count: number; unit: string; comment: string; freeHeld?: PGASize }

/** A block of the private heap summary: the heap itself (depth 0) or the sub-heaps at one depth. */
export interface PGABlock {
  line: number
  title: string
  depth: number
  total: PGASize
  commented?: PGASize
  permanent?: PGASize
  free?: PGASize
  emptyExtents?: PGASize
  rows: PGABlockRow[]
}

export interface PGAInstance { line: number; scope: string; name: string; value: string }
export interface PGAKV { line: number; name: string; value: string }

/** "Begin session detail for pid N" ... "End session detail". */
export interface PGASession {
  from: number
  to: number
  pid: number
  sid: number
  serial: number
  user?: string
  pdb?: string
  ospid?: string
  image?: string
  machine?: string
  program?: string
  currentSql?: string
}

export interface PGAProc {
  line: number
  percent?: number
  ospid: string
  name: string
  pdb?: string
  used: PGASize
  alloc: PGASize
  freeable?: PGASize
  session?: PGASession
}

export interface PGAProcesses {
  line: number
  totalAllocated?: PGASize
  mga?: string
  top: PGAProc[]
  all: PGAProc[]
  allOmitted?: number
}

export interface PGAEstimated { line: number; snapshots: number; processes: number; rows: PGAUse[]; omitted?: number }

export interface PGASummary {
  kind: 'pga-summary'
  node: string
  from: number
  to: number
  lines: number
  note: string
  top: PGAUse[]
  topLine?: number
  private: PGABlock[]
  instance: PGAInstance[]
  processes?: PGAProcesses
  estimated?: PGAEstimated
  swap: PGAKV[]
  /** the ORA-04030 or ORA-04036 printed above or inside the block, and what the block says about pga_aggregate_limit: both absent in a dump taken on request */
  error?: MemError
  limit?: PGALimit
  /** the lines where the private heap summary is printed again; `private` is the first one */
  privateAgain?: number[]
}

/** What a dump says about pga_aggregate_limit. */
export interface PGALimit {
  line: number
  /** "Process may have gone over pga_aggregate_limit", "ksm_4036_dump: pga limit exceeded" */
  text: string
  /** The instance's figures, in the incident: "Instance is using 6172 MB of PGA and instance limit is 5120 MB", "Instance had max alloc  6578 MB of PGA". */
  used?: PGASize
  limit?: PGASize
  maxAlloc?: PGASize
  /** The process's, in its own trace file: "Just allocated 65536 bytes" and, in a background process, "PGA LIMIT: pid 81148 has 0 MB tunable, 6 MB untunable, and 0 MB freeable". */
  allocated?: number
  ospid?: string
  tunable?: PGASize
  untunable?: PGASize
  freeable?: PGASize
  /** "ksedsts()+426<-ksm_pga_limit_short_stack()+1094<-..." */
  shortStack?: string
  stackLine?: number
  /** SignalLine is the line "signalling ORA-4036 interrupt"; 0 when the process was not interrupted. */
  signalLine?: number
}

export interface PGADetail {
  kind: 'pga-detail'
  node: string
  from: number
  to: number
  lines: number
  pid?: number
  ospid?: number
  rows: PGAUse[]
  bytes: number
  chunks: number
  omitted?: number
}

// ---- the call stack reading (stack.go) ------------------------------------------------------------------------------------------------------

/** The dump's start line: "Starting a non-incident diagnostic dump (flags=0x0, level=2, mask=0x0)". `line` is 0 when the node holds none. */
export interface DumpStart { line: number; incident: boolean; level: number; flags: string; mask: string; text?: string }
/** A line of the file with its number. */
export interface DumpLine { line: number; text: string }
/** "about to signal 942" and "Name: MTK_NO_SUCH_TABLE". */
export interface DumpSignal { line: number; code: number; ora: string; name?: string }
/** An incident file's problem: its id, the problem key ("ORA 6544 [pevm_peruws_callback-1]"), the bracketed arguments of the error line that opens the file's error stack. */
export interface DumpIncident { id: string; problem: string; args: string[]; line: number }
/** What a dump says about its error; absent from the reading when it names none. */
export interface DumpError { lines: DumpLine[]; signal?: DumpSignal; incident?: DumpIncident }
/** "Current SQL Statement for this session": `title` the title's line, `from`..`to` the text's lines (from > to: empty). */
export interface DumpStatement { sqlId: string; text: string; truncated?: boolean; title: number; from: number; to: number }
/** A row of the PL/SQL call stack, innermost first (`n` 1 = innermost); `at` the line of the row. */
export interface PLSQLFrame { n: number; handle: string; line: number; object: string; type: string; name: string; at: number }
/** A frame of the call stack, innermost first; `offset` absent for a frame that prints none; `own`: a frame of the dump itself. */
export interface StackFrame { n: number; function: string; offset?: number; text: string; callee: string; line: number; tableLine?: number; own?: boolean; component?: string; errorSignaled?: boolean }
/** A bind of a cursor: `value` as printed (a string keeps its quotes), `line` 0 when the bind prints none. */
export interface DumpBind { pos: number; dty: number; type?: string; noDef?: boolean; avl?: number; value?: string; line?: number; lineTo?: number }
/** A cursor of the session cursor dump: `group` "open" or "cached"; `bindCount` counts all the binds, `binds` lists the first ones. */
export interface DumpCursor { sqlId: string; group: string; number?: number; state?: string; statement?: string; from: number; to: number; bindCount: number; binds: DumpBind[] }
/** A dump nested in this one (a process state, a heap), by node. */
export interface DumpLink { kind: string; node: string; title: string; from: number; to: number }

/** The reading of a diagnostic dump (`api/diag/reading` of a diagdump, an incident and its "Dump for incident" part). */
export interface CallStack {
  kind: 'callstack'
  node: string
  from: number
  to: number
  lines: number
  start: DumpStart
  error?: DumpError
  barriers: DumpLine[]
  statement?: DumpStatement
  plsql: PLSQLFrame[]
  plsqlLine?: number
  frames: StackFrame[]
  /** "binary" (the frame headers of the Binary Stack Dump), "table" (the Call Stack Trace table) or "none" */
  framesSource: string
  framesLine?: number
  binaryFrames: number
  tableFrames: number
  tableAgrees?: boolean
  /** how many leading frames belong to the dump itself */
  own: number
  /** "f1()+off<-f2()+off<-...", innermost first; the second without the dump's own frames */
  shortStack: string
  shortStackNoOwn: string
  cursors: DumpCursor[]
  cursorsTotal: number
  links: DumpLink[]
  notes: string[]
}

// ---- the process state reading (procstate.go) -----------------------------------------------------------------------------------------------

/** The process's own state object. */
export interface ProcInfo { line: number; address: string; pid?: number; serial?: number; ospid?: string; osUser?: string; name?: string; flags?: string; program?: string }
/** A session the dump names ("inst: 1, sid: 52, ser: 41898"). */
export interface SessionRef { inst: number; sid: number; serial: number; key: string; line: number }
/** "row_wait_obj#: 108609, block#: 169252, row#: 6, file# 12". */
export interface RowWait { obj: number; block: number; row: number; file: number; line: number }
/** A session blocked by this one that the dump describes (one, however many there are). */
export interface ProcWaiter extends SessionRef { event?: string; params: string[]; rowWait?: RowWait; minBlockedSec?: number }
/** An entry of the current wait stack (entry 0 is the one waited for now); `seconds` is "total=" of its wait times. */
export interface WaitEntry { level: number; event: string; params?: string; seconds?: number; line: number }
/** An entry of the Session Wait History, latest first. */
export interface WaitHistory { n: number; event: string; params?: string; seconds?: number; line: number }
/** What the session's text says about its wait. */
export interface ProcWait {
  inWait: boolean
  line?: number
  stack: WaitEntry[]
  lastEndedSec?: number
  blocked: boolean
  blockers: SessionRef[]
  blockersCount?: number
  finalBlocker?: SessionRef
  blockedCount: number
  blockedLine?: number
  waiters: ProcWaiter[]
  history: WaitHistory[]
  historyTotal: number
  historyLine?: number
  elapsedSec?: number
}
/** A session state object with what its text says. */
export interface ProcSession {
  address: string
  line: number
  from: number
  to: number
  sid: number
  serial: number
  /** "sid.serial", the 10046 session id */
  key: string
  userId?: number
  user?: string
  containerId?: number
  containerUid?: string
  container?: string
  machine?: string
  program?: string
  clientOsUser?: string
  clientOspid?: string
  module?: string
  action?: string
  service?: string
  command?: number
  commandName?: string
  commandLine?: number
  sql?: string
  sqlId?: string
  sqlText?: string
  sqlLine?: number
  prevSql?: string
  prevSqlId?: string
  prevSqlText?: string
  prevSqlLine?: number
  wait?: ProcWait
}
/** A count of state objects of one type, as printed ("LIBRARY OBJECT LOCK", number 118). */
export interface ObjectType { type: string; number: number; count: number }
export interface ProcObjects { total: number; depth: number; byType: ObjectType[]; typesOther?: number }
/** An "Enqueue Dump" of the state objects: held (`mode`) or requested. */
export interface ProcEnqueue { resource: string; type: string; mode: string; requested?: boolean; flag?: string; in?: string; session?: string; line: number }
/** A row of a transaction's Block List. */
export interface BlockRow { itli: number; rdba: string; sqlId: string; obj: number; line: number }
export interface ProcTransaction { address: string; session?: string; line: number; xid?: string; undoBlocks?: number; undoRecords?: number; begin?: string; blocks: BlockRow[]; blocksTotal: number }
export interface ProcDMLLock { address: string; session?: string; line: number; table: number; flags?: string; mode?: number; modeName?: string }
/** A library object lock or pin. */
export interface ProcLibObject { address: string; session?: string; line: number; handle: string; mode: string; namespace?: string; type?: string; name?: string; sqlId?: string; count?: number }

/** The reading of a process state (a PROCESS STATE dump, or a `PROCESS n: name` of a system state). */
export interface ProcState {
  kind: 'procstate'
  node: string
  from: number
  to: number
  lines: number
  /** "process state" or "process" */
  scope: string
  process?: ProcInfo
  sessions: ProcSession[]
  sessionsTotal: number
  objects: ProcObjects
  enqueues: ProcEnqueue[]
  enqueuesTotal: number
  enqueuesOther?: number
  transactions: ProcTransaction[]
  transactionsTotal: number
  dmlLocks: ProcDMLLock[]
  dmlLocksTotal: number
  locks: ProcLibObject[]
  locksTotal: number
  pins: ProcLibObject[]
  pinsTotal: number
  shortStack?: string
  shortStackNoOwn?: string
  shortStackOwn?: number
  shortStackLine?: number
  notes: string[]
}

// ---- the system state reading (sysstate.go) ------------------------------------------------------------------------------------------------

/** The short stack of the process that took the dump, printed before the section. */
export interface SysCaller { line: number; stack: string; stackNoOwn: string; own: number }

/** The processes of the summary counted (all of them, listed or not). */
export interface SysCounts {
  processes: number
  /** foreground (USER) */
  user: number
  /** named processes */
  background: number
  pseudo: number
  /** idle processes of every kind; the idle background ones are hidden by default */
  idle: number
  idleBackground: number
  /** with no session (sid 0 ser 0, or the pseudo process) */
  withoutSession: number
  omitted?: number
}

/** A row of the process table: the dump's own summary line, completed from the process's body. */
export interface SysProc {
  pid: number
  name: string
  /** foreground, background, pseudo */
  kind: string
  /** as printed ("2188", "2299_2300" for a thread) */
  ospid?: string
  sid: number
  serial: number
  /** "sid.serial"; absent for a process with no session */
  session?: string
  /** the summary line */
  line: number
  /** what the summary says it waits for; absent when it prints none */
  event?: string
  /** the wait class of the event reference, '' for an event it does not know */
  class?: string
  /** the event of the body's wait stack when it is not the summary's (the bodies are written later); `waitSec` belongs to it */
  bodyEvent?: string
  idle: boolean
  background: boolean
  /** the session of the process is the one that took the dump */
  caller?: boolean
  cmd?: string
  blockedBy: SessionRef[]
  finalBlocker?: SessionRef
  /** the id of the PROCESS n node of the outline (its process reading) and its first line */
  node?: string
  nodeLine?: number
  body: boolean
  flags?: string
  user?: string
  container?: string
  module?: string
  action?: string
  program?: string
  machine?: string
  command?: number
  inWait: boolean
  waitSec?: number
  lastWaitEndedSec?: number
  blocks: number
  blocked: boolean
  sqlId?: string
  sqlText?: string
  sqlLine?: number
  sqlHandle?: string
  sessionLine?: number
}

/** A session of the blocker tree; the roots are the final blockers. */
export interface SysTreeNode {
  /** "sid.serial" */
  session: string
  sid: number
  serial: number
  inst?: number
  /** not one of this dump's processes (another instance, a stale serial) */
  foreign?: boolean
  /** the direct blockers lead back to it: the tree is cut here */
  cycle?: boolean
  pid?: number
  user?: string
  module?: string
  action?: string
  event?: string
  waitSec?: number
  inWait: boolean
  sqlId?: string
  sqlText?: string
  cmd?: string
  blocks: number
  descendants: number
  finalBlocker?: string
  alsoBlockedBy?: string[]
  node?: string
  line: number
  children: SysTreeNode[]
}

/** The reading of a system state (`api/diag/reading` of a node of kind `sysstate`). */
export interface SysState {
  kind: 'sysstate'
  node: string
  from: number
  to: number
  lines: number
  /** the text in the parentheses of the title as printed ("level=10, with short stacks") */
  level: string
  levelNum?: number
  shortStacks: boolean
  titleLine: number
  /** the oradebug command that took the dump, from the line before the section */
  command?: string
  commandLine?: number
  caller?: SysCaller
  /** the session that wrote the trace ("sid.serial") */
  session?: string
  summaryLine?: number
  summaryMarks: boolean
  bodyMarks: boolean
  counts: SysCounts
  processes: SysProc[]
  processesOmitted: number
  tree: SysTreeNode[]
  treeNodes: number
  treeOmitted: number
  /** sessions that name a direct blocker */
  blocked: number
  roots: number
  ended: boolean
  notes: string[]
}

// ---- the hang analysis reading (hang.go) ---------------------------------------------------------------------------------------------------

/** An entry of "Chains most likely to have caused the hang". */
export interface HangListed { letter: string; chain: number; signature: string; events: string[]; hash?: string; line: number }

/** An entry of a session's wait history in a hang analysis, latest first. */
export interface HangWait { n: number; event: string; waitedSec?: number; gapSec?: number; waitId?: number; params: string[]; line: number; gapLabel?: string }

/** One session of a chain, in the order the dump prints them: the first waits, each next one blocks the one before, the last is the head. */
export interface HangSession {
  position: number
  line: number
  from: number
  to: number
  instance?: string
  osId?: string
  processId?: number
  process?: string
  sid: number
  serial: number
  /** "sid.serial" */
  key: string
  /** as printed: the dump joins the module with what follows it in a buffer */
  module?: string
  moduleNum?: number
  pdbId?: number
  pdb?: string
  waiting: boolean
  event?: string
  state?: string
  params: string[]
  timeInWaitSec?: number
  heurTimeInWaitSec?: number
  timeoutSec?: number
  /** "55.970964 sec" or "never" */
  timeoutText?: string
  waitId?: number
  blocking?: number
  lastWaitText?: string
  /** "current sql_id": the HIGH 32 BITS of the statement's sql_id as a number; not the sql_id, not the hash value */
  sqlIdHigh?: number
  sqlText?: string
  sqlCut?: boolean
  shortStack?: string
  shortStackNoOwn?: string
  shortStackOwn?: number
  history: HangWait[]
  historyTotal: number
  historyLine?: number
}

export interface HangChain {
  n: number
  line: number
  from: number
  to: number
  /** "Non-intersecting chains" or "Sessions in an involuntary wait or not in a wait" */
  group?: string
  signature?: string
  /** the head's event first */
  events: string[]
  hash?: string
  listed: boolean
  letter?: string
  sessions: HangSession[]
  sessionsTotal: number
}

/** A row of "State of ALL nodes": "[254]/1/255/22508/0xa299efe8/13912/NLEAF/[51]". */
export interface HangNode { line: number; num: number; cnode: number; sid: number; serial: number; key: string; session: string; ospid: string; state: string; adj: number[] }
export interface HangNodes { line: number; header?: string; rows: HangNode[]; total: number }
export interface HangDumps { line: number; level?: number; local?: HangNodes; lines: string[]; ended: boolean }

/** The reading of a hang analysis (`api/diag/reading` of a node of kind `hang`). */
export interface HangReading {
  kind: 'hang'
  node: string
  from: number
  to: number
  lines: number
  instances: string[]
  level?: number
  /** "oradebug"; absent in the event form */
  initiatedBy?: string
  headerLine: number
  delays: string[]
  listed: HangListed[]
  chains: HangChain[]
  chainsTotal: number
  nodes?: HangNodes
  extra: string[]
  dumps?: HangDumps
  ended: boolean
  notes: string[]
}

// ---- the deadlock reading (deadlock.go) ----------------------------------------------------------------------------------------------------

/** One side of a row of the deadlock graph; a cell the dump leaves empty is absent. */
export interface DeadlockParty { process?: number; session?: number; holds?: string; waits?: string; serial?: number; key?: string }
export interface DeadlockRow { line: number; resource: string; type: string; blocker: DeadlockParty; waiter: DeadlockParty }
export interface DeadlockGraph { line: number; header: string[]; rows: DeadlockRow[]; rowsTotal: number }
/** `waiter` waits for `resource`, which `blocker` holds. */
export interface DeadlockEdge { waiter: string; blocker: string; resource: string; mode?: string; line: number }
export interface DeadlockCycle { closed: boolean; sessions: string[]; edges: DeadlockEdge[] }
export interface DeadlockSession {
  line: number
  from: number
  to: number
  number: number
  heldResource?: string
  acquired?: string
  acquiredSec?: number
  sid: number
  serial: number
  key: string
  audsid?: number
  userId?: number
  user?: string
  container?: string
  containerId?: number
  containerName?: string
  pid?: number
  osUser?: string
  ospid?: string
  image?: string
  clientOsUser?: string
  clientOspid?: string
  machine?: string
  program?: string
  module?: string
  action?: string
  sqlText?: string
  sqlLine?: number
  sqlCut?: boolean
  inGraph: boolean
}
/** The session that wrote the trace: ORA-00060 is raised in one of the sessions of the cycle and its process writes the dump. */
export interface DeadlockVictim { session: string; line: number; inGraph: boolean }
export interface DeadlockRowWaits { line: number; session: number; noRow?: boolean; obj?: string; rowid?: string; objn?: number; file?: number; block?: number; slot?: number }
export interface DeadlockRowsWaited { line: number; rows: DeadlockRowWaits[]; total: number }
/** The diagnostic dump nested in the section: its call stack reading is `node`'s. */
export interface DeadlockDump { node: string; from: number; to: number; title: string }

/** The reading of a deadlock graph (`api/diag/reading` of a node of kind `deadlock`). */
export interface Deadlock {
  kind: 'deadlock'
  node: string
  from: number
  to: number
  lines: number
  /** "ORA-00060" */
  ora: string
  line: number
  /** "Transaction Deadlock" */
  type?: string
  graph: DeadlockGraph
  cycle: DeadlockCycle
  sessions: DeadlockSession[]
  sessionsTotal: number
  sessionsLine?: number
  sessionsEnded: boolean
  victim?: DeadlockVictim
  rowsWaited?: DeadlockRowsWaited
  dump?: DeadlockDump
  notes: string[]
}

// ---- the shape, for the test that compares this file with the Go types ---------------------------------------------------------------------

// ---- the SGA memory summary (sga.go) ----------------------------------------------------------------------------------------------------------

/** The reading of an sga-summary node. */
export interface SGASummary {
  kind: 'sga-summary'
  node: string
  from: number
  to: number
  lines: number
  /** the end line was not reached */
  cut?: boolean
  /** Error is the ORA-04031 the dump was written for, Request the block's own account of it. */
  error?: MemError
  request?: SGARequest
  /** the block's own settings: how often it is written, when it was last */
  settings: PGAKV[]
  /** the largest uses per pool, rounded as printed */
  pools: SGAPool[]
  /** Names is the exact list, most bytes first; Smaller what it sums up as "sum of smaller allocations"; Bytes the sum of all (with Smaller); Free its "free memory" row. */
  names: SGAName[]
  namesLine?: number
  namesOmitted?: number
  smaller: number
  smallerLine?: number
  bytes: number
  free: number
  subpools: number
  pdbs: SGAPDB[]
  extents: SGAExtents[]
  /** "total heap extent count = 68" */
  extentTotal?: number
  granuleSize?: number
  reserved: SGAReserved[]
  stateObjects?: SGAStateObj
  components: SGAComponent[]
  checks: HeapCheck[]
  /** SGAFreeNote or SGAFreeNoteReserved, when the dump has a request */
  note?: string
}

/** The error a memory dump was written for: ORA-04031, ORA-04030 or ORA-04036, with what its message says (the fields are empty when the message has another form, as in another language). */
export interface MemError {
  line: number
  /** "ORA-04031" */
  code: string
  text: string
  /** the bytes asked for */
  bytes?: number
  /** "shared pool" (ORA-04031) */
  pool?: string
  /** what it was for: "select value$ from sys.props..." (ORA-04031) */
  object?: string
  /** "SQLA" */
  heap?: string
  /** "tmp" */
  comment?: string
}

/** The "Allocation Request Summary" of an ORA-04031 block. */
export interface SGARequest {
  line: number
  /** "Allocation request for: tmp" */
  comment: string
  /** "Requested from SQLA, Heap: 0x94c279d0, size: 40" */
  heap: string
  desc: string
  bytes: number
  /** Subpool and Duration say which extents the heap takes its memory from (idx= and dur= of its header, the pair of "pool (1,3): extent count"); absent when the header has none (idx=0). */
  subpool?: number
  duration?: number
  /** its HEAP DUMP header */
  heapLine?: number
}

/** "TOP n MEMORY USES FOR pool" and "TOP n MAXIMUM MEMORY USES FOR pool". */
export interface SGAPool {
  /** as printed: "SGA HEAP" (the shared pool), "LARGE POOL" */
  name: string
  line: number
  rows: SGAUse[]
  /** "Total free memory" */
  free?: PGASize
  /** "Total memory alloc." */
  alloc?: PGASize
  /** "Grand total" */
  total?: PGASize
}

/** An allocation of the two lists: its size now and the most it has been. */
export interface SGAUse {
  name: string
  pdb?: number
  line: number
  /** absent when it is only in the list of the maxima */
  size?: PGASize
  percent?: number
  /** absent when it is only in the list of the sizes now */
  max?: PGASize
}

/** A row of the exact list. */
export interface SGAName {
  line: number
  subpool: number
  name: string
  /** container id; absent for free memory */
  pdb?: number
  bytes: number
  max: number
  chunks: number
}

/** A row of "PDB USAGE IN THE SHARED POOL"; Listed is the sum of the exact list's rows with its number. */
export interface SGAPDB {
  line: number
  id: number
  total: PGASize
  uncached: PGASize
  cached: PGASize
  listed: number
}

/** "pool (1,3): extent count = 39". */
export interface SGAExtents {
  line: number
  subpool: number
  duration: number
  count: number
}

/** A line of "RESERVED FREE MEMORY USAGE": a reserved list, or the totals of a sub-pool and duration, which alone have the memory and the free memory. */
export interface SGAReserved {
  line: number
  subpool: number
  duration: number
  /** default, medium, large; "Totals" */
  list: string
  memory?: number
  free?: number
  reserved: number
  reservedFree: number
  reservedUsed: number
}

/** "SO PRIVATE SGA MEMORY BREAKDOWN": the state objects in the SGA. */
export interface SGAStateObj {
  line: number
  total: SGACount
  allocated: SGACount
  free: SGACount
  rows: SGAStateRow[]
}

/** "95094 =    12 MB". */
export interface SGACount {
  count: number
  size: PGASize
}

/** A type of state object. */
export interface SGAStateRow {
  line: number
  type: string
  inUse: number
  notInUse: number
  free: number
  total: number
  size: PGASize
  percent: number
}

/** A component of the SGA: its granules now ("COMPONENT NAME : shared pool, curnum=68, ...") and what the resize history sums up ("shared pool   start 1040 MB  now 1088 MB  6 grows   0 shrinks"). */
export interface SGAComponent {
  name: string
  line?: number
  granules?: number
  target?: number
  min?: number
  start?: PGASize
  now?: PGASize
  grows: number
  shrinks: number
  resizeLine?: number
}

// ---- the parallel execution trace (px.go) ------------------------------------------------------------------------------------------------------

/** Whose file it is: the session that ran the statement, a parallel execution server, or not known. */
export type PXRole = 'coordinator' | 'server' | ''
/** How a run came out; absent when the trace does not say. */
export type PXOutcome = 'parallel' | 'downgraded' | 'serial' | 'refused'

/** The reading of a px node (all its runs) or of a px-run node (that one). */
export interface PXReading {
  /** "px" */
  kind: 'px'
  node: string
  from: number
  to: number
  lines: number
  /** Role: whose file it is: "coordinator" (the session that ran the statement), "server" (a parallel execution server, P000 ...), "" when no run says. */
  role: PXRole
  runs: PXRun[]
  /** RunsOmitted counts the runs after the first PXRunCap. */
  runsOmitted?: number
  /** Blackbox: the lines of the PX Blackbox dumps, which are not read (they repeat the ones above). */
  blackboxLines?: number
}

/** One parallelizer from its start to the release of its servers. */
export interface PXRun {
  /** "start parallelizer pxid:1 rwsrid:1" */
  line: number
  last: number
  pxid: number
  rwsid: number
  /** SameStatement: the trace prints no statement for it: a further parallelizer of the statement before it. */
  sameStatement?: boolean
  /** as PXReading.Role */
  role: PXRole
  sqlId?: string
  planHash?: number
  sql?: string
  user?: string
  module?: string
  action?: string
  /** "2026-12-21 11:03:56.909" */
  start: string
  /** ms from Start to its last line with a time */
  elapsed: number
  /** Outcome is one of the PX... constants, "" when the trace does not say (a server's file, a cut file). */
  outcome?: PXOutcome
  /** Requested is "threads requested", DOP "actual num slaves alloc'd" (the servers of one set), as printed; absent when the trace has no such line. */
  requested?: number
  dop?: number
  /** Reason is Oracle's own words for the last reduction ("DOP downgrade due to insufficient number of processes") and ReasonCode its number. */
  reason?: string
  reasonCode?: number
  /** PlanDOP and PlanDOPReason are the plan's "dop" and "dop_reason" ("table property"). */
  planDop?: number
  planDopReason?: string
  /** MaxServers and TargetServers are parallel_max_servers and parallel_servers_target as the instance line of the trace gives them (mxslv, tgsl); CPUs its cpus. */
  cpus?: number
  maxServers?: number
  targetServers?: number
  queue?: PXQueue
  reductions: PXReduction[]
  /** Steps are the lines the degree was decided on, as printed, in file order. */
  steps: PXStep[]
  /** server sets */
  sets?: number
  servers: PXServer[]
  objects: PXObject[]
  /** Granules and Blocks are what the coordinator made (the sum of its granule generators). */
  granules?: number
  blocks?: number
  work: PXWork[]
  checks: HeapCheck[]
  /** Messages are the non-zero lines of the message statistics printed when the servers are released. */
  messages?: PXCount[]
  /** of a server's file */
  qcInst?: number
  /** the OS process of the coordinator: its trace file has it in its name */
  qcSpid?: number
  /** the largest "PGA: InUse", bytes */
  pgaPeak?: number
}

/** What the trace says about statement queueing. */
export interface PXQueue {
  line: number
  /** "Statement is queuable? YES" */
  queuable: boolean
  /** Waited is the time between that line and the start of the parallelizer in ms, for a queuable statement: the time in the queue, when there was one. */
  waited?: number
}

/** "threads reduced from 16 to 8 due to not enough slaves". */
export interface PXReduction {
  line: number
  from: number
  to: number
  /** "not enough slaves", "not enough slaves for 2nd set" */
  cause: string
  code?: number
  /** the words after the code */
  reason?: string
}

/** A line of the trace. */
export interface PXStep {
  line: number
  text: string
}

/** A line of the servers acquired: "P00W set 1 inst 1 spid 809229". */
export interface PXServer {
  line: number
  name: string
  set: number
  inst: number
  spid: number
}

/** A segment the coordinator divides into granules. */
export interface PXObject {
  line: number
  /** MTK.MTK_PX_BIG */
  name: string
  objn: number
  blocks: number
  extents: number
  parts?: number
}

/** What the servers of one DFO (a data flow operation: the part of the plan one server set runs) did, as far as the coordinator's trace says: the granules it handed them and when they reported. */
export interface PXWork {
  dfo: number
  /** the server set that ran it */
  set?: number
  /** Granules and Blocks handed out. 0 for a DFO that scans nothing: it works on the rows another DFO sends it, and the trace does not say how many each server got. */
  granules: number
  blocks: number
  /** the object, when its size names one of PXRun.Objects */
  object?: string
  shares: PXShare[]
}

/** One server's part. The times are ms after PXRun.Start. */
export interface PXShare {
  /** its number in the DFO (slv) */
  slave: number
  /** P013 */
  name?: string
  /** the first line about it */
  line: number
  granules: number
  blocks: number
  /** the execute message was sent to it */
  first?: number
  /** its last granule was sent */
  last?: number
  /** it reported that it is done */
  done?: number
}

/** A line of the message statistics. */
export interface PXCount {
  line: number
  name: string
  value: number
}

/**
 * The JSON keys of each Go type as this file declares them: `req` always present in the engine's JSON, `opt` may be left out (Go `omitempty`). The key of a
 * type is its Go name. data/diagreadings.test.ts reads heap.go, pga.go, stack.go, procstate.go and digest.go and fails when a field is there that is missing here.
 */
export const READING_KEYS: Record<string, { req: string[]; opt: string[] }> = {
  HeapReading: {
    req: ['kind', 'node', 'name', 'desc', 'from', 'to', 'lines', 'extents', 'chunks', 'bytes', 'heapSize', 'flags', 'checks', 'byType', 'byComment', 'comments', 'freeLists', 'subheaps', 'subheapsTotal', 'largest', 'run'],
    opt: ['parent', 'parentNode', 'depth', 'pdb', 'otherComments', 'permanent', 'unpinned', 'otherSubheaps', 'runMore', 'runLabel'],
  },
  HeapFlags: { req: [], opt: ['contents', 'pdbFiltered', 'sampled', 'sampledPercent', 'noExtents', 'cut'] },
  HeapContents: { req: ['blocks', 'lines'], opt: [] },
  HeapCheck: { req: ['name', 'what', 'state', 'computed'], opt: ['printed', 'line', 'diff', 'reason'] },
  HeapType: { req: ['type', 'chunks', 'bytes'], opt: ['variants'] },
  HeapVariant: { req: ['type', 'chunks', 'bytes'], opt: [] },
  HeapComment: { req: ['comment', 'types', 'chunks', 'bytes', 'line'], opt: ['suffixes'] },
  HeapTypeShare: { req: ['type', 'chunks', 'bytes'], opt: [] },
  HeapOther: { req: ['count', 'chunks', 'bytes'], opt: [] },
  HeapFreeLists: { req: ['present', 'chunks', 'bytes', 'buckets'], opt: ['line', 'printed', 'reserved'] },
  HeapBucket: { req: ['n', 'size', 'chunks', 'bytes'], opt: [] },
  HeapReserved: { req: ['title', 'line', 'chunks', 'bytes', 'buckets'], opt: ['printed'] },
  HeapPermanent: { req: ['line', 'chunks', 'bytes'], opt: ['printed'] },
  HeapUnpinned: { req: ['line', 'bytes', 'rcr', 'trn'], opt: [] },
  HeapSub: { req: ['desc', 'name', 'held', 'chunks', 'line'], opt: ['size', 'extents', 'node'] },
  HeapLargest: { req: ['desc', 'name', 'size', 'line'], opt: ['node'] },
  HeapRun: { req: ['node', 'name', 'desc', 'size', 'from', 'to'], opt: ['parent', 'depth'] },
  HeapLines: { req: ['node', 'lines', 'more', 'total'], opt: ['next'] },
  PGASize: { req: ['text', 'bytes'], opt: [] },
  PGAUse: { req: ['line', 'size', 'count', 'unit', 'comment'], opt: ['percent', 'category', 'heap', 'ds', 'dsParent', 'chunks'] },
  PGASummary: { req: ['kind', 'node', 'from', 'to', 'lines', 'note', 'top', 'private', 'instance', 'swap'], opt: ['topLine', 'processes', 'estimated', 'error', 'limit', 'privateAgain'] },
  PGALimit: { req: ['line', 'text'], opt: ['used', 'limit', 'maxAlloc', 'allocated', 'ospid', 'tunable', 'untunable', 'freeable', 'shortStack', 'stackLine', 'signalLine'] },

  PGABlock: { req: ['line', 'title', 'depth', 'total', 'rows'], opt: ['commented', 'permanent', 'free', 'emptyExtents'] },
  PGABlockRow: { req: ['line', 'size', 'count', 'unit', 'comment'], opt: ['freeHeld'] },
  PGAInstance: { req: ['line', 'scope', 'name', 'value'], opt: [] },
  PGAKV: { req: ['line', 'name', 'value'], opt: [] },
  PGAProcesses: { req: ['line', 'top', 'all'], opt: ['totalAllocated', 'mga', 'allOmitted'] },
  PGAProc: { req: ['line', 'ospid', 'name', 'used', 'alloc'], opt: ['percent', 'pdb', 'freeable', 'session'] },
  PGASession: { req: ['from', 'to', 'pid', 'sid', 'serial'], opt: ['user', 'pdb', 'ospid', 'image', 'machine', 'program', 'currentSql'] },
  PGAEstimated: { req: ['line', 'snapshots', 'processes', 'rows'], opt: ['omitted'] },
  PGADetail: { req: ['kind', 'node', 'from', 'to', 'lines', 'rows', 'bytes', 'chunks'], opt: ['pid', 'ospid', 'omitted'] },
  CallStack: { req: ['kind', 'node', 'from', 'to', 'lines', 'start', 'barriers', 'plsql', 'frames', 'framesSource', 'binaryFrames', 'tableFrames', 'own', 'shortStack', 'shortStackNoOwn', 'cursors', 'cursorsTotal', 'links', 'notes'], opt: ['error', 'statement', 'plsqlLine', 'framesLine', 'tableAgrees'] },
  DumpStart: { req: ['line', 'incident', 'level', 'flags', 'mask'], opt: ['text'] },
  DumpLine: { req: ['line', 'text'], opt: [] },
  DumpError: { req: ['lines'], opt: ['signal', 'incident'] },
  DumpSignal: { req: ['line', 'code', 'ora'], opt: ['name'] },
  DumpIncident: { req: ['id', 'problem', 'args', 'line'], opt: [] },
  DumpStatement: { req: ['sqlId', 'text', 'title', 'from', 'to'], opt: ['truncated'] },
  PLSQLFrame: { req: ['n', 'handle', 'line', 'object', 'type', 'name', 'at'], opt: [] },
  StackFrame: { req: ['n', 'function', 'text', 'callee', 'line'], opt: ['offset', 'tableLine', 'own', 'component', 'errorSignaled'] },
  DumpCursor: { req: ['sqlId', 'group', 'from', 'to', 'bindCount', 'binds'], opt: ['number', 'state', 'statement'] },
  DumpBind: { req: ['pos', 'dty'], opt: ['type', 'noDef', 'avl', 'value', 'line', 'lineTo'] },
  DumpLink: { req: ['kind', 'node', 'title', 'from', 'to'], opt: [] },
  ProcState: { req: ['kind', 'node', 'from', 'to', 'lines', 'scope', 'sessions', 'sessionsTotal', 'objects', 'enqueues', 'enqueuesTotal', 'transactions', 'transactionsTotal', 'dmlLocks', 'dmlLocksTotal', 'locks', 'locksTotal', 'pins', 'pinsTotal', 'notes'], opt: ['process', 'enqueuesOther', 'shortStack', 'shortStackNoOwn', 'shortStackOwn', 'shortStackLine'] },
  ProcInfo: { req: ['line', 'address'], opt: ['pid', 'serial', 'ospid', 'osUser', 'name', 'flags', 'program'] },
  ProcSession: { req: ['address', 'line', 'from', 'to', 'sid', 'serial', 'key'], opt: ['userId', 'user', 'containerId', 'containerUid', 'container', 'machine', 'program', 'clientOsUser', 'clientOspid', 'module', 'action', 'service', 'command', 'commandName', 'commandLine', 'sql', 'sqlId', 'sqlText', 'sqlLine', 'prevSql', 'prevSqlId', 'prevSqlText', 'prevSqlLine', 'wait'] },
  ProcWait: { req: ['inWait', 'stack', 'blocked', 'blockers', 'blockedCount', 'waiters', 'history', 'historyTotal'], opt: ['line', 'lastEndedSec', 'blockersCount', 'finalBlocker', 'blockedLine', 'historyLine', 'elapsedSec'] },
  WaitEntry: { req: ['level', 'event', 'line'], opt: ['params', 'seconds'] },
  SessionRef: { req: ['inst', 'sid', 'serial', 'key', 'line'], opt: [] },
  ProcWaiter: { req: ['params'], opt: ['event', 'rowWait', 'minBlockedSec'] },
  RowWait: { req: ['obj', 'block', 'row', 'file', 'line'], opt: [] },
  WaitHistory: { req: ['n', 'event', 'line'], opt: ['params', 'seconds'] },
  ProcObjects: { req: ['total', 'depth', 'byType'], opt: ['typesOther'] },
  ObjectType: { req: ['type', 'number', 'count'], opt: [] },
  ProcEnqueue: { req: ['resource', 'type', 'mode', 'line'], opt: ['requested', 'flag', 'in', 'session'] },
  ProcTransaction: { req: ['address', 'line', 'blocks', 'blocksTotal'], opt: ['session', 'xid', 'undoBlocks', 'undoRecords', 'begin'] },
  BlockRow: { req: ['itli', 'rdba', 'sqlId', 'obj', 'line'], opt: [] },
  ProcDMLLock: { req: ['address', 'line', 'table'], opt: ['session', 'flags', 'mode', 'modeName'] },
  ProcLibObject: { req: ['address', 'line', 'handle', 'mode'], opt: ['session', 'namespace', 'type', 'name', 'sqlId', 'count'] },
  SysState: { req: ['kind', 'node', 'from', 'to', 'lines', 'level', 'shortStacks', 'titleLine', 'summaryMarks', 'bodyMarks', 'counts', 'processes', 'processesOmitted', 'tree', 'treeNodes', 'treeOmitted', 'blocked', 'roots', 'ended', 'notes'], opt: ['levelNum', 'command', 'commandLine', 'caller', 'session', 'summaryLine'] },
  SysCaller: { req: ['line', 'stack', 'stackNoOwn', 'own'], opt: [] },
  SysCounts: { req: ['processes', 'user', 'background', 'pseudo', 'idle', 'idleBackground', 'withoutSession'], opt: ['omitted'] },
  SysProc: { req: ['pid', 'name', 'kind', 'sid', 'serial', 'line', 'idle', 'background', 'blockedBy', 'body', 'inWait', 'blocks', 'blocked'], opt: ['ospid', 'session', 'event', 'class', 'bodyEvent', 'caller', 'cmd', 'finalBlocker', 'node', 'nodeLine', 'flags', 'user', 'container', 'module', 'action', 'program', 'machine', 'command', 'waitSec', 'lastWaitEndedSec', 'sqlId', 'sqlText', 'sqlLine', 'sqlHandle', 'sessionLine'] },
  SysTreeNode: { req: ['session', 'sid', 'serial', 'inWait', 'blocks', 'descendants', 'line', 'children'], opt: ['inst', 'foreign', 'cycle', 'pid', 'user', 'module', 'action', 'event', 'waitSec', 'sqlId', 'sqlText', 'cmd', 'finalBlocker', 'alsoBlockedBy', 'node'] },
  HangReading: { req: ['kind', 'node', 'from', 'to', 'lines', 'instances', 'headerLine', 'delays', 'listed', 'chains', 'chainsTotal', 'extra', 'ended', 'notes'], opt: ['level', 'initiatedBy', 'nodes', 'dumps'] },
  HangListed: { req: ['letter', 'chain', 'signature', 'events', 'line'], opt: ['hash'] },
  HangChain: { req: ['n', 'line', 'from', 'to', 'events', 'listed', 'sessions', 'sessionsTotal'], opt: ['group', 'signature', 'hash', 'letter'] },
  HangSession: { req: ['position', 'line', 'from', 'to', 'sid', 'serial', 'key', 'waiting', 'params', 'history', 'historyTotal'], opt: ['instance', 'osId', 'processId', 'process', 'module', 'moduleNum', 'pdbId', 'pdb', 'event', 'state', 'timeInWaitSec', 'heurTimeInWaitSec', 'timeoutSec', 'timeoutText', 'waitId', 'blocking', 'lastWaitText', 'sqlIdHigh', 'sqlText', 'sqlCut', 'shortStack', 'shortStackNoOwn', 'shortStackOwn', 'historyLine'] },
  HangWait: { req: ['n', 'event', 'params', 'line'], opt: ['waitedSec', 'gapSec', 'waitId', 'gapLabel'] },
  HangNodes: { req: ['line', 'rows', 'total'], opt: ['header'] },
  HangNode: { req: ['line', 'num', 'cnode', 'sid', 'serial', 'key', 'session', 'ospid', 'state', 'adj'], opt: [] },
  HangDumps: { req: ['line', 'lines', 'ended'], opt: ['level', 'local'] },
  Deadlock: { req: ['kind', 'node', 'from', 'to', 'lines', 'ora', 'line', 'graph', 'cycle', 'sessions', 'sessionsTotal', 'sessionsEnded', 'notes'], opt: ['type', 'sessionsLine', 'victim', 'rowsWaited', 'dump'] },
  DeadlockGraph: { req: ['line', 'header', 'rows', 'rowsTotal'], opt: [] },
  DeadlockRow: { req: ['line', 'resource', 'type', 'blocker', 'waiter'], opt: [] },
  DeadlockParty: { req: [], opt: ['process', 'session', 'holds', 'waits', 'serial', 'key'] },
  DeadlockCycle: { req: ['closed', 'sessions', 'edges'], opt: [] },
  DeadlockEdge: { req: ['waiter', 'blocker', 'resource', 'line'], opt: ['mode'] },
  DeadlockSession: { req: ['line', 'from', 'to', 'number', 'sid', 'serial', 'key', 'inGraph'], opt: ['heldResource', 'acquired', 'acquiredSec', 'audsid', 'userId', 'user', 'container', 'containerId', 'containerName', 'pid', 'osUser', 'ospid', 'image', 'clientOsUser', 'clientOspid', 'machine', 'program', 'module', 'action', 'sqlText', 'sqlLine', 'sqlCut'] },
  DeadlockVictim: { req: ['session', 'line', 'inGraph'], opt: [] },
  DeadlockRowsWaited: { req: ['line', 'rows', 'total'], opt: [] },
  DeadlockRowWaits: { req: ['line', 'session'], opt: ['noRow', 'obj', 'rowid', 'objn', 'file', 'block', 'slot'] },
  DeadlockDump: { req: ['node', 'from', 'to', 'title'], opt: [] },
  PXReading: { req: ['kind', 'node', 'from', 'to', 'lines', 'role', 'runs'], opt: ['runsOmitted', 'blackboxLines'] },
  PXRun: { req: ['line', 'last', 'pxid', 'rwsid', 'role', 'start', 'elapsed', 'reductions', 'steps', 'servers', 'objects', 'work', 'checks'], opt: ['sameStatement', 'sqlId', 'planHash', 'sql', 'user', 'module', 'action', 'outcome', 'requested', 'dop', 'reason', 'reasonCode', 'planDop', 'planDopReason', 'cpus', 'maxServers', 'targetServers', 'queue', 'sets', 'granules', 'blocks', 'messages', 'qcInst', 'qcSpid', 'pgaPeak'] },
  PXQueue: { req: ['line', 'queuable'], opt: ['waited'] },
  PXReduction: { req: ['line', 'from', 'to', 'cause'], opt: ['code', 'reason'] },
  PXStep: { req: ['line', 'text'], opt: [] },
  PXServer: { req: ['line', 'name', 'set', 'inst', 'spid'], opt: [] },
  PXObject: { req: ['line', 'name', 'objn', 'blocks', 'extents'], opt: ['parts'] },
  PXWork: { req: ['dfo', 'granules', 'blocks', 'shares'], opt: ['set', 'object'] },
  PXShare: { req: ['slave', 'line', 'granules', 'blocks'], opt: ['name', 'first', 'last', 'done'] },
  PXCount: { req: ['line', 'name', 'value'], opt: [] },
  SGASummary: { req: ['kind', 'node', 'from', 'to', 'lines', 'settings', 'pools', 'names', 'smaller', 'bytes', 'free', 'subpools', 'pdbs', 'extents', 'reserved', 'components', 'checks'], opt: ['cut', 'error', 'request', 'namesLine', 'namesOmitted', 'smallerLine', 'extentTotal', 'granuleSize', 'stateObjects', 'note'] },
  MemError: { req: ['line', 'code', 'text'], opt: ['bytes', 'pool', 'object', 'heap', 'comment'] },
  SGARequest: { req: ['line', 'comment', 'heap', 'desc', 'bytes'], opt: ['subpool', 'duration', 'heapLine'] },
  SGAPool: { req: ['name', 'line', 'rows'], opt: ['free', 'alloc', 'total'] },
  SGAUse: { req: ['name', 'line'], opt: ['pdb', 'size', 'percent', 'max'] },
  SGAName: { req: ['line', 'subpool', 'name', 'bytes', 'max', 'chunks'], opt: ['pdb'] },
  SGAPDB: { req: ['line', 'id', 'total', 'uncached', 'cached', 'listed'], opt: [] },
  SGAExtents: { req: ['line', 'subpool', 'duration', 'count'], opt: [] },
  SGAReserved: { req: ['line', 'subpool', 'duration', 'list', 'reserved', 'reservedFree', 'reservedUsed'], opt: ['memory', 'free'] },
  SGAStateObj: { req: ['line', 'total', 'allocated', 'free', 'rows'], opt: [] },
  SGACount: { req: ['count', 'size'], opt: [] },
  SGAStateRow: { req: ['line', 'type', 'inUse', 'notInUse', 'free', 'total', 'size', 'percent'], opt: [] },
  SGAComponent: { req: ['name', 'grows', 'shrinks'], opt: ['line', 'granules', 'target', 'min', 'start', 'now', 'resizeLine'] },

  Digest: { req: ['outline'], opt: ['readings', 'readingsOmitted'] },
  DigestNode: { req: ['children'], opt: ['more'] },
}

/** The Go types that embed another and so carry its JSON keys flat (`ProcWaiter` embeds `SessionRef`): the drift test and the fixture check read them so. */
export const READING_EMBEDS: Record<string, string[]> = { ProcWaiter: ['SessionRef'] }

/** Fields this file has before the Go files do (written here first when the Go side is not in yet): the drift test lets them be absent from the Go side. None today. */
export const READING_AHEAD: Record<string, string[]> = {}

// ---- the kinds ------------------------------------------------------------------------------------------------------------------------------

export const isHeap = (r: DiagReading): r is DiagReading & HeapReading => r.kind === 'heap'
export const isPgaSummary = (r: DiagReading): r is DiagReading & PGASummary => r.kind === 'pga-summary'
export const isCallStack = (r: DiagReading): r is DiagReading & CallStack => r.kind === 'callstack'
export const isProcState = (r: DiagReading): r is DiagReading & ProcState => r.kind === 'procstate'
export const isPgaDetail = (r: DiagReading): r is DiagReading & PGADetail => r.kind === 'pga-detail'
export const isSysState = (r: DiagReading): r is DiagReading & SysState => r.kind === 'sysstate'
export const isHang = (r: DiagReading): r is DiagReading & HangReading => r.kind === 'hang'
export const isPX = (r: DiagReading): r is DiagReading & PXReading => r.kind === 'px'
export const isSgaSummary = (r: DiagReading): r is DiagReading & SGASummary => r.kind === 'sga-summary'
export const isDeadlock = (r: DiagReading): r is DiagReading & Deadlock => r.kind === 'deadlock'

const arr = <T>(v: T[] | null | undefined): T[] => v ?? []

/** A heap reading with the lists Go may leave `null` made empty. */
export function normalizeHeap(raw: DiagReading): HeapReading {
  const r = raw as unknown as HeapReading
  const fl = r.freeLists ?? ({} as Partial<HeapFreeLists>)
  return {
    ...r,
    flags: r.flags ?? {},
    checks: arr(r.checks),
    byType: arr(r.byType).map((t) => (t.variants ? { ...t, variants: arr(t.variants) } : t)),
    byComment: arr(r.byComment).map((c) => ({ ...c, types: arr(c.types) })),
    freeLists: { ...fl, present: !!fl.present, chunks: fl.chunks ?? 0, bytes: fl.bytes ?? 0, buckets: arr(fl.buckets), ...(fl.reserved ? { reserved: arr(fl.reserved).map((x) => ({ ...x, buckets: arr(x.buckets) })) } : null) },
    subheaps: arr(r.subheaps),
    subheapsTotal: r.subheapsTotal ?? arr(r.subheaps).length,
    largest: arr(r.largest),
    run: arr(r.run),
  }
}

/** A PGA summary with the lists Go may leave `null` made empty. */
export function normalizePgaSummary(raw: DiagReading): PGASummary {
  const r = raw as unknown as PGASummary
  return {
    ...r,
    top: arr(r.top),
    private: arr(r.private).map((b) => ({ ...b, rows: arr(b.rows) })),
    instance: arr(r.instance),
    swap: arr(r.swap),
    ...(r.processes ? { processes: { ...r.processes, top: arr(r.processes.top), all: arr(r.processes.all) } } : null),
    ...(r.estimated ? { estimated: { ...r.estimated, rows: arr(r.estimated.rows) } } : null),
  }
}

/** A PGA detail with the lists Go may leave `null` made empty. */
export function normalizePgaDetail(raw: DiagReading): PGADetail {
  const r = raw as unknown as PGADetail
  return { ...r, rows: arr(r.rows) }
}

/** A call stack reading with the lists Go may leave `null` made empty. */
export function normalizeCallStack(raw: DiagReading): CallStack {
  const r = raw as unknown as CallStack
  return {
    ...r,
    ...(r.error ? { error: { ...r.error, lines: arr(r.error.lines) } } : null),
    barriers: arr(r.barriers),
    plsql: arr(r.plsql),
    frames: arr(r.frames),
    cursors: arr(r.cursors).map((c) => ({ ...c, binds: arr(c.binds) })),
    links: arr(r.links),
    notes: arr(r.notes),
  }
}

const normWait = (w: ProcWait): ProcWait => ({ ...w, stack: arr(w.stack), blockers: arr(w.blockers), waiters: arr(w.waiters).map((x) => ({ ...x, params: arr(x.params) })), history: arr(w.history) })

/** A process state reading with the lists Go may leave `null` made empty. */
export function normalizeProcState(raw: DiagReading): ProcState {
  const r = raw as unknown as ProcState
  return {
    ...r,
    sessions: arr(r.sessions).map((s) => (s.wait ? { ...s, wait: normWait(s.wait) } : s)),
    objects: { ...r.objects, byType: arr(r.objects?.byType) },
    enqueues: arr(r.enqueues),
    transactions: arr(r.transactions).map((t) => ({ ...t, blocks: arr(t.blocks) })),
    dmlLocks: arr(r.dmlLocks),
    locks: arr(r.locks),
    pins: arr(r.pins),
    notes: arr(r.notes),
  }
}

const normTree = (t: SysTreeNode): SysTreeNode => ({ ...t, children: arr(t.children).map(normTree) })

/** A system state reading with the lists Go may leave `null` made empty. */
export function normalizeSysState(raw: DiagReading): SysState {
  const r = raw as unknown as SysState
  return {
    ...r,
    processes: arr(r.processes).map((p) => ({ ...p, blockedBy: arr(p.blockedBy) })),
    processesOmitted: r.processesOmitted ?? 0,
    tree: arr(r.tree).map(normTree),
    notes: arr(r.notes),
  }
}

const normNodes = (n: HangNodes): HangNodes => ({ ...n, rows: arr(n.rows).map((x) => ({ ...x, adj: arr(x.adj) })) })

/** A hang reading with the lists Go may leave `null` made empty. */
export function normalizeHang(raw: DiagReading): HangReading {
  const r = raw as unknown as HangReading
  return {
    ...r,
    instances: arr(r.instances),
    delays: arr(r.delays),
    listed: arr(r.listed).map((l) => ({ ...l, events: arr(l.events) })),
    chains: arr(r.chains).map((c) => ({
      ...c,
      events: arr(c.events),
      sessions: arr(c.sessions).map((s) => ({ ...s, params: arr(s.params), history: arr(s.history).map((h) => ({ ...h, params: arr(h.params) })) })),
    })),
    extra: arr(r.extra),
    ...(r.nodes ? { nodes: normNodes(r.nodes) } : null),
    ...(r.dumps ? { dumps: { ...r.dumps, lines: arr(r.dumps.lines), ...(r.dumps.local ? { local: normNodes(r.dumps.local) } : null) } } : null),
    notes: arr(r.notes),
  }
}

/** A deadlock reading with the lists Go may leave `null` made empty. */
export function normalizeDeadlock(raw: DiagReading): Deadlock {
  const r = raw as unknown as Deadlock
  return {
    ...r,
    graph: { ...r.graph, header: arr(r.graph?.header), rows: arr(r.graph?.rows), rowsTotal: r.graph?.rowsTotal ?? arr(r.graph?.rows).length },
    cycle: { closed: !!r.cycle?.closed, sessions: arr(r.cycle?.sessions), edges: arr(r.cycle?.edges) },
    sessions: arr(r.sessions),
    ...(r.rowsWaited ? { rowsWaited: { ...r.rowsWaited, rows: arr(r.rowsWaited.rows) } } : null),
    notes: arr(r.notes),
  }
}

/** A PX reading with the lists Go may leave `null` made empty. */
export function normalizePX(raw: DiagReading): PXReading {
  const r = raw as unknown as PXReading
  return {
    ...r,
    runs: arr(r.runs).map((x) => ({
      ...x, reductions: arr(x.reductions), steps: arr(x.steps), servers: arr(x.servers), objects: arr(x.objects), checks: arr(x.checks),
      work: arr(x.work).map((w) => ({ ...w, shares: arr(w.shares) })),
    })),
  }
}

/** An SGA memory summary with the lists Go may leave `null` made empty. */
export function normalizeSgaSummary(raw: DiagReading): SGASummary {
  const r = raw as unknown as SGASummary
  return {
    ...r,
    settings: arr(r.settings),
    pools: arr(r.pools).map((p) => ({ ...p, rows: arr(p.rows) })),
    names: arr(r.names),
    pdbs: arr(r.pdbs),
    extents: arr(r.extents),
    reserved: arr(r.reserved),
    ...(r.stateObjects ? { stateObjects: { ...r.stateObjects, rows: arr(r.stateObjects.rows) } } : null),
    components: arr(r.components),
    checks: arr(r.checks),
  }
}
