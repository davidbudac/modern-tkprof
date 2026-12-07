import type { Plan } from './types'
import type { TraceDoc } from './doc'

/** Hosted visualizer (davidbudac/ora-explain-plan-viz). */
export const DEFAULT_PLAN_VIZ = 'https://davidbudac.github.io/ora-explain-plan-viz/'
/** Where `mtkprof serve` (and the engine) serve the visualizer built into mtkprof, relative to the UI's origin (internal/planviz). */
export const BUILTIN_PLAN_VIZ_PATH = '/planviz/'
/** This browser's choice (the ⚙ of a plan, CLI UI and standalone HTML): '' none, 'builtin', 'hosted', or a URL (a custom visualizer). */
export const PLAN_VIZ_KEY = 'mtkprof.planVizUrl'

/**
 * The longest link each way of opening takes, in characters (docs/DESIGN.md § Plans). The plan rides in the fragment, which no
 * server sees, so only the client side limits it:
 * - `browser`: a link the browser opens itself, or one the desktop hands to the system browser on macOS and Linux. Under Linux's
 *   128 KiB limit of one program argument (xdg-open passes the link as one) and what current browsers take (Chromium 2 MiB,
 *   Firefox 1 MiB, Safari far more than this).
 * - `appWindow`: the desktop's own window of the built-in visualizer (Chromium's limit of a URL is 2 MiB).
 * - `windowsShell`: Windows hands a link to the default browser through ShellExecute, which cuts it silently at about 2,083
 *   characters (INTERNET_MAX_URL_LENGTH); the visualizer then reports a corrupt link.
 */
export const LINK_LIMITS = { browser: 100_000, appWindow: 2_000_000, windowsShell: 2_000 } as const
/** Links longer than this are not opened from a browser page; the plan is copied as JSON instead. */
export const MAX_LINK_CHARS = LINK_LIMITS.browser
/** A copied link longer than this often breaks in mail (lines wrapped at 76 or 998 characters) and in chat and office apps (about 2,000). */
export const SHARE_WARN_CHARS = 2_000

/** Which visualizer: the one built into mtkprof, the hosted one, or another URL (e.g. a local `npm run dev` of the visualizer). */
export type PlanVizKind = 'builtin' | 'hosted' | 'custom'

/** Where "Open in plan viz" sends a plan, as the shell resolves it. */
export interface PlanVizTarget {
  kind: PlanVizKind
  /** base URL; `#gz=…` is appended */
  base: string
  /** where the choice comes from, for the hint: 'Settings', 'this browser', '-plan-viz-url', 'default' */
  from: string
  /** the longest link this way of opening takes */
  maxLink: number
  /** why that limit, for the note shown when a link is longer */
  limitWhy: string
  /** the shell opens the link itself (the desktop); rejects with a message the plan block shows */
  open?(url: string): Promise<void>
  /** base of the link "Copy link" copies when the opened one is no use outside this app (the desktop's built-in window: the hosted one) */
  shareBase?: string
  /** the shell's own place to change it (the desktop's Settings); without it the plan's ⚙ edits this browser's choice */
  configure?(): void
}

export const isWebUrl = (s: string): boolean => {
  try {
    const u = new URL(s)
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.host
  } catch { return false }
}

/** The problem with a custom visualizer URL, or null when it is fine (an absolute http(s) URL). */
export function planVizUrlProblem(s: string): string | null {
  const v = s.trim()
  if (!v) return 'Enter the visualizer\'s address, e.g. http://localhost:5173/'
  let u: URL
  try { u = new URL(v) } catch { return 'Not a URL: it needs http:// or https:// and a host' }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    // "localhost:5173" parses with the scheme "localhost:"
    if (/^[\w.-]+:\d+(?:[/?#]|$)/.test(v)) return `It needs http:// or https:// in front, e.g. http://${v}`
    return `Only http and https links can be opened, not ${u.protocol.replace(/:$/, '')}`
  }
  if (!u.host) return 'The URL has no host'
  return null
}

const norm = (u: string) => u.replace(/#.*$/, '').replace(/\/+$/, '')

/** The kind of a base URL: the hosted one, the built-in one (`builtin`, when this page has one), or custom. */
export function planVizKindOf(base: string, builtin?: string): PlanVizKind {
  if (norm(base) === norm(DEFAULT_PLAN_VIZ)) return 'hosted'
  if (builtin && norm(base) === norm(builtin)) return 'builtin'
  return 'custom'
}

const KIND_LABEL: Record<PlanVizKind, string> = { builtin: 'Built-in', hosted: 'Hosted', custom: 'Custom' }
export const planVizKindLabel = (k: PlanVizKind): string => KIND_LABEL[k]

/**
 * The target of a page without a shell target (the CLI's UI, a standalone HTML file): this browser's choice, else the document's
 * `planViz` (`-plan-viz-url`), else the built-in visualizer where the page was served by mtkprof (`builtin`), else the hosted one.
 * Links open in the browser (`LINK_LIMITS.browser`).
 */
export function resolvePlanViz(doc: Pick<TraceDoc, 'planViz'>, opts: { builtin?: string; choice?: string } = {}): PlanVizTarget {
  const { builtin } = opts
  const limit = { maxLink: LINK_LIMITS.browser, limitWhy: 'what browsers reliably open' }
  const choice = (opts.choice ?? '').trim()
  const of = (base: string, from: string): PlanVizTarget => ({ kind: planVizKindOf(base, builtin), base, from, ...limit })
  if (choice === 'builtin' && builtin) return { kind: 'builtin', base: builtin, from: 'this browser', ...limit }
  if (choice === 'hosted') return { kind: 'hosted', base: DEFAULT_PLAN_VIZ, from: 'this browser', ...limit }
  if (choice && choice !== 'builtin' && isWebUrl(choice)) return of(choice, 'this browser')
  const docBase = doc.planViz ? absolute(doc.planViz) : ''
  if (docBase) return of(docBase, '-plan-viz-url')
  if (builtin) return { kind: 'builtin', base: builtin, from: 'default', ...limit }
  return { kind: 'hosted', base: DEFAULT_PLAN_VIZ, from: 'default', ...limit }
}

/** A document's `planViz` as an absolute URL (a relative one against this page); '' when it is not a web URL. */
function absolute(u: string): string {
  try {
    const abs = new URL(u, typeof location === 'undefined' ? undefined : location.href).href
    return isWebUrl(abs) ? abs : ''
  } catch { return '' }
}

// ---- this browser's choice (localStorage), shared by every plan block of the page ----

const listeners = new Set<() => void>()

export function planVizOverride(): string {
  try { return localStorage.getItem(PLAN_VIZ_KEY)?.trim() ?? '' } catch { return '' }
}

export function setPlanVizOverride(url: string): void {
  try {
    const v = url.trim()
    if (v) localStorage.setItem(PLAN_VIZ_KEY, v); else localStorage.removeItem(PLAN_VIZ_KEY)
  } catch { /* storage unavailable */ }
  for (const l of listeners) l()
}

/** For `useSyncExternalStore`: a change of the choice here or in another tab of this browser. */
export function subscribePlanVizOverride(cb: () => void): () => void {
  listeners.add(cb)
  const onStorage = (e: StorageEvent) => { if (e.key === PLAN_VIZ_KEY || e.key === null) cb() }
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(cb)
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage)
  }
}

export type PlanRow = Record<string, string | number>

/** One object per plan line, in the visualizer's JSON contract (see docs/DESIGN.md § Plans). `execution` is the 1-based ordinal of this dump among the statement's dumps with the same plan hash. */
export function planRows(doc: TraceDoc, plan: Plan): PlanRow[] {
  const st = doc.statements[plan.statement]
  const sameHash = doc.plansOf(plan.statement).filter((p) => p.planHash === plan.planHash)
  const execution = Math.max(1, sameHash.findIndex((p) => p.id === plan.id) + 1)
  const lines = doc.planLines.slice(plan.first, plan.first + plan.n)
  return lines.map((l, i) => {
    const r: PlanRow = { id: l.id }
    if (!(l.parentId === 0 || (i === 0 && l.depth === 0))) r.parent_id = l.parentId
    r.depth = l.depth
    r.operation = l.op
    if (l.object) r.object_name = l.object
    if (l.obj > 0) r.object_id = l.obj
    if (l.card >= 0) r.cardinality = l.card
    if (l.size >= 0) r.bytes = l.size
    if (l.cost >= 0) r.cost = l.cost
    r.actual_rows = l.rows
    r.starts = l.starts
    r.actual_elapsed_time = l.timeUs
    r.cr_buffer_gets = l.cr
    r.physical_reads = l.pr
    r.physical_writes = l.pw
    r.sql_id = st?.sqlId ?? ''
    r.plan_hash_value = String(plan.planHash)
    if (i === 0) { r.sql_text = st?.text ?? ''; r.execution = execution; r.trace_line = plan.line }
    return r
  })
}

export const canGzip = typeof CompressionStream !== 'undefined'

async function gzip(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

function base64url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** `#gz=<base64url(gzip(json))>`: the plan as the visualizer reads it from a link's fragment. Throws when CompressionStream is missing. */
export async function planVizFragment(rows: PlanRow[]): Promise<string> {
  if (!canGzip) throw new Error('CompressionStream is not available')
  const payload = JSON.stringify({ plans: [{ rawInput: JSON.stringify(rows) }], viewMode: 'hierarchical' })
  return `#gz=${base64url(await gzip(payload))}`
}

/** `${base}#gz=<base64url(gzip(json))>`; the plan travels only in the fragment. Throws when CompressionStream is missing. */
export async function planVizUrl(base: string, rows: PlanRow[]): Promise<string> {
  return withFragment(base, await planVizFragment(rows))
}

export const withFragment = (base: string, fragment: string): string => `${base.replace(/#.*$/, '')}${fragment}`
