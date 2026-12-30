// A small hand-built trace set for the unit tests (not a trace fixture: it only has the columns the code under test reads).
import { TraceDoc } from './doc'
import type { OptDump, OptFile } from './opt'
import type { RawDump } from './diag'
import type { RawDocument, RawOpt, StmtStats, CallStats, FileEntry, Context, Event, Statement, Cursor, Plan, PlanLine, Transaction } from './types'

export const zeroCallStats = (): CallStats => ({
  count: 0, misses: 0, cpu: 0, elapsed: 0, disk: 0, query: 0, current: 0, rows: 0, waitUs: 0, idleUs: 0,
  selfCpu: 0, selfElapsed: 0, selfDisk: 0, selfQuery: 0, selfCurrent: 0,
})

export function zeroStmt(id: number): StmtStats {
  return {
    id, parse: zeroCallStats(), exec: zeroCallStats(), fetch: zeroCallStats(), close: zeroCallStats(), other: zeroCallStats(), total: zeroCallStats(), allCalls: zeroCallStats(),
    elapsed: 0, selfElapsed: 0, cpu: 0, selfCpu: 0, waitUs: 0, idleUs: 0, childUs: 0, executions: 0, hardParses: 0, cursors: 1, errors: 0, minDepth: 0, maxDepth: 0, topLevel: true,
    firstWallUs: 0, lastWallUs: 0, firstTim: 0, lastTim: 0, parents: null, children: null, plans: null, planHashes: null,
  }
}

export interface WaitSpec {
  ctx: number; stmt: number; event: number; ela: number; tim: number; idle?: boolean
  /** between two calls (flag 1); `idle` is flag 2 */
  between?: boolean
  /** the rest default to: line i+1, cursor = stmt, call -1, p1..p3 0, obj -1, dep 0, flags from `between` and `idle` */
  line?: number; cursor?: number; call?: number; p1?: number; p2?: number; p3?: number; obj?: number; dep?: number; flags?: number
}

export interface CallSpec {
  ctx: number; stmt: number; kind: number; e: number; c?: number; tim?: number; parent?: number; dep?: number; mis?: number; r?: number
  selfE?: number; selfC?: number; waitEla?: number; idleEla?: number
  /** default to: line i+1, cursor = stmt, execNo 0, type 0 (a CLOSE's type), plh 0 */
  line?: number; cursor?: number; execNo?: number; type?: number; plh?: number
}

export interface DocOpts {
  files?: FileEntry[]; contexts?: Partial<Context>[]; waits?: WaitSpec[]; events?: Event[]
  /** statements after 0 and 1: ids 2, 3, ... in this order, `sql<id>` / `select <id>`, no cursors but those of `cursors` */
  statements?: Partial<Statement>[]
  /** cursors after 0 and 1: ids 2, 3, ..., number = id, statement 0, context 0, each added to its statement's `cursors` */
  cursors?: Partial<Cursor>[]
  /** id = index, statement 0, cursor 0; `first` and `n` are counted from the `planLines` of that plan (which must be adjacent) */
  plans?: Partial<Plan>[]
  /** plan 0, id = its place in the plan from 1, hasStats, the rest 0 or '' */
  planLines?: Partial<PlanLine>[]
  /** id = index, line = index + 1, a commit (rollback 0) of context 0 with no call */
  transactions?: Partial<Transaction>[]
}

const file = (idx: number, name: string, extra: Partial<FileEntry> = {}): FileEntry => ({
  idx, path: `/t/${name}`, name, size: 1000 * (idx + 1), lines: 100 * (idx + 1), firstTim: 1000 * (idx + 1), lastTim: 1000 * (idx + 1) + 500, firstWallUs: 0, lastWallUs: 0,
  processPid: String(100 + idx), instance: 'ORCL', traceFile: name, px: false, chain: idx, followed: false, ...extra,
})

/**
 * Files: 0 `qc.trc` (contexts 0, 1), 1 `px_p000.trc` (context 2, a PX slave attached to context 0), 2 `other.trc` (context 3).
 * Statements 0 and 1 (no wall clock, one cursor each). `opts` adds statements, cursors, plans and transactions; a call or a wait
 * names its own line, cursor and (a call) execNo, type and plh when the default does not do.
 */
export async function makeDoc(calls: CallSpec[], opts: DocOpts = {}): Promise<TraceDoc> {
  const files = opts.files ?? [file(0, 'qc.trc'), file(1, 'px_p000.trc', { px: true }), file(2, 'other.trc')]
  const ctxs: Partial<Context>[] = opts.contexts ?? [
    { fileIdx: 0 }, { fileIdx: 0 }, { fileIdx: 1, px: true, parent: 0, process: '4242' }, { fileIdx: 2 },
  ]
  const col = (f: (c: CallSpec, i: number) => number) => calls.map(f)
  const waits = opts.waits ?? []
  const wcol = (f: (w: WaitSpec, i: number) => number) => waits.map(f)
  const statements = [0, 1].map((id) => ({ id, kind: 0, sqlId: `sql${id}`, text: `select ${id}`, cursors: [id], hashValue: id, firstLine: 1, parsingUserId: 1, minDepth: 0 }))
  for (const s of opts.statements ?? []) { const id = statements.length; statements.push({ id, kind: 0, sqlId: `sql${id}`, text: `select ${id}`, cursors: [], hashValue: id, firstLine: 1, parsingUserId: 1, minDepth: 0, ...s }) }
  const cursors: Partial<Cursor>[] = [0, 1].map((id) => ({ id, context: 0 }))
  for (const c of opts.cursors ?? []) {
    const id = cursors.length
    const cur = { id, number: id, statement: 0, line: 0, depth: 0, tim: 0, planHash: 0, context: 0, implicit: false, assumed: false, execs: 0, closed: false, ...c }
    cursors.push(cur)
    const of = statements[cur.statement]
    if (of && !of.cursors.includes(cur.id)) of.cursors.push(cur.id)
  }
  const planLines = (opts.planLines ?? []).map((l) => ({ plan: 0, line: 0, id: 0, parentId: 0, pos: 1, depth: 0, obj: 0, op: '', object: '', rows: 0, starts: 0, cr: 0, pr: 0, pw: 0, timeUs: 0, cost: 0, size: 0, card: 0, hasStats: true, ...l }))
  const seen = new Map<number, number>()
  planLines.forEach((l, i) => { const k = (seen.get(l.plan) ?? 0) + 1; seen.set(l.plan, k); if (opts.planLines![i].id === undefined) l.id = k })
  const plans = (opts.plans ?? []).map((p, i) => {
    const id = p.id ?? i
    return { id, line: 0, cursor: 0, statement: 0, planHash: 0, first: Math.max(0, planLines.findIndex((l) => l.plan === id)), n: seen.get(id) ?? 0, ...p }
  })
  const transactions = (opts.transactions ?? []).map((t, i) => ({ id: i, line: i + 1, rollback: 0, readOnly: 0, tim: 0, wallUs: 0, call: -1, context: 0, ...t }))
  const raw = {
    tool: 'test', version: '1', generated: '', format: 3,
    file: { path: '/t/qc.trc', headers: [], traceFile: 'qc.trc', version: '19', instance: 'ORCL', node: '', machine: '', systemName: '', processPid: '1', truncated: false, files },
    span: { firstTim: 1000, lastTim: 4000 },
    statements, cursors,
    contexts: ctxs.map((c, id) => ({ id, line: id + 1, sessionId: '', clientId: '', service: '', module: '', action: '', clientDriver: '', containerId: '', process: '', ...c })),
    events: opts.events ?? [], plans, planLines, transactions, errors: [], markers: [],
    diag: { lines: 0, bytes: 0, unknownLines: 0, unattributedWaits: 0, timeAnchors: 0, lineKinds: {} },
    unknown: null,
    facts: {
      calls: {
        n: calls.length,
        line: col((c, i) => c.line ?? i + 1), kind: col((c) => c.kind), cursor: col((c) => c.cursor ?? c.stmt), stmt: col((c) => c.stmt),
        c: col((c) => c.c ?? 0), e: col((c) => c.e), p: col(() => 0), cr: col(() => 0), cu: col(() => 0), mis: col((c) => c.mis ?? 0), r: col((c) => c.r ?? 0),
        dep: col((c) => c.dep ?? 0), og: col(() => 0), plh: col((c) => c.plh ?? 0), tim: col((c) => c.tim ?? 0), type: col((c) => c.type ?? 0),
        parent: col((c) => c.parent ?? -1), selfE: col((c) => c.selfE ?? c.e), selfC: col((c) => c.selfC ?? c.c ?? 0), selfP: col(() => 0), selfCR: col(() => 0), selfCU: col(() => 0),
        ctx: col((c) => c.ctx), execNo: col((c) => c.execNo ?? 0), bindSet: col(() => -1), waitEla: col((c) => c.waitEla ?? 0), idleEla: col((c) => c.idleEla ?? 0), nWaits: col(() => 0), flags: col(() => 0),
      },
      waits: {
        n: waits.length,
        line: wcol((w, i) => w.line ?? i + 1), cursor: wcol((w) => w.cursor ?? w.stmt), stmt: wcol((w) => w.stmt), call: wcol((w) => w.call ?? -1), event: wcol((w) => w.event), ela: wcol((w) => w.ela),
        p1: wcol((w) => w.p1 ?? 0), p2: wcol((w) => w.p2 ?? 0), p3: wcol((w) => w.p3 ?? 0), obj: wcol((w) => w.obj ?? -1), tim: wcol((w) => w.tim), ctx: wcol((w) => w.ctx), dep: wcol((w) => w.dep ?? 0), flags: wcol((w) => w.flags ?? ((w.between ? 1 : 0) | (w.idle ? 2 : 0))),
      }, bindSets: { n: 0 }, binds: { n: 0, type: [], value: [] },
    },
    stats: { statements: statements.map((s) => zeroStmt(s.id)), profile: { label: '', totalUs: 0, cpuUs: 0, waitUs: 0, idleUs: 0, unaccountedUs: 0, rows: [] }, events: [], timeline: [], bucketUs: 0 },
  }
  return TraceDoc.fromRaw(raw as unknown as RawDocument)
}

/** A 10053 document: the empty 10046 model plus `opt` (and, with `notes`, the document's notes). */
export async function makeOptDoc(opt: RawOpt, notes?: string[]): Promise<TraceDoc> {
  const d = await makeDoc([])
  Object.assign(d, { opt })
  if (notes) Object.assign(d.diag, { notes })
  return d
}

/** A diag document: the empty 10046 model plus `dump` (and, with `notes`, the document's notes). */
export async function makeDiagDoc(dump: RawDump, notes?: string[]): Promise<TraceDoc> {
  const d = await makeDoc([])
  Object.assign(d, { dump })
  if (notes) Object.assign(d.diag, { notes })
  return d
}

/** A minimal OptFile of `n` dumps, each `size` lines long, one after the other from line 10 (the dumps' models are made by `optDumpOf`). */
export function optFileOf(n: number, size = 20): OptFile {
  const dumps = Array.from({ length: n }, (_, i) => {
    const from = 10 + i * size
    return { idx: i, from, end: from + size - 1, viewFrom: from, viewTo: from + size - 1, lineCount: size, sqlId: `sqlid${i}`, nth: 1, stmtText: 'select 1', sqlStart: 'select 1', tables: ['T'], planHash: '', runCount: 0, unplaced: 0 }
  })
  return { name: 'opt.trc', lines: 10 + n * size, release: 'Oracle Database 19c Enterprise Edition Release 19.0.0.0.0 - Production', version: '19.27.0.0.0', tested: true, records10046: 0, dumps }
}

/** The model of dump `idx` of `file` as the engine's JSON gives it: what Go leaves empty is `null`. */
export function optDumpOf(file: OptFile, idx: number, digest: { from: number; to: number }[] = []): OptDump {
  const info = file.dumps[idx]
  return { ...info, stmtLine: info.from, stmtTo: info.from, tree: { id: 'dump', kind: 'dump', label: 'dump', crumb: 'dump', from: info.viewFrom, to: info.viewTo, lvl: 0 }, landmarks: null, folds: null, runs: null, sql: null, legend: null, banners: null, roles: null, hints: null, binds: null, altered: null, bindLines: null, digest, plan: null } as unknown as OptDump
}
