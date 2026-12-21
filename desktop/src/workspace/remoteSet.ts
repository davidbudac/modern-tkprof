/**
 * Trace sets whose files are on an ssh host (docs/REMOTE.md § Remote inputs): the origin a set carries, the
 * words that name it, the paths a line of the paths box can name (`user@host[:port]:/path`, `ssh://user@host[:port]/path`),
 * and how an engine session's local copies map back to the remote paths they came from. Pure.
 */
import type { Entry } from '../connections/model'
import type { FileInfo, SessionInfo } from '../engine'

/** Where the files of a set are: an ssh connection (by id); the set's `paths` are then absolute paths on that host. */
export interface RemoteRef {
  connection: string
}

/** The remote origin of a stored set (`workspace.json`): the field as written, or undefined for anything that is not one (an old file has none). */
export function cleanRemote(v: unknown): RemoteRef | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const c = (v as { connection?: unknown }).connection
  return typeof c === 'string' && c !== '' ? { connection: c } : undefined
}

/**
 * A session opened from the copies in the engine's cache because the ssh host could not be reached at all (docs/REMOTE.md § Offline):
 * what `SessionInfo.remote` says, as the tab keeps it. `copiedAt` is when the oldest copy was made (RFC 3339; empty when the engine did
 * not say), `error` the connection error that sent the open to the copies.
 */
export interface Offline {
  copiedAt: string
  error: string
}

/** The offline state of a session, or undefined when it was opened from the host (or is not a remote session, or has not found out yet). */
export function offlineOf(info: Pick<SessionInfo, 'remote'>): Offline | undefined {
  const r = info.remote
  return r?.offline ? { copiedAt: r.copiedAt ?? '', error: r.offlineError ?? '' } : undefined
}

const two = (n: number) => String(n).padStart(2, '0')

/** `2026-12-21 13:03` in the local time zone, as the command line prints the time of a copy; '' for a time that is not one. */
export function copyStamp(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

/** What an offline tab says about its trace: `copy of 2026-12-21 13:03, because the host was unreachable`. */
export function offlineText(o: Offline): string {
  const at = copyStamp(o.copiedAt)
  return `${at ? `copy of ${at}` : 'an earlier copy'}, because the host was unreachable`
}

/** The name and address a remote origin is shown with: the connection's name, or its id when the connection is gone. */
export interface OriginLabel {
  name: string
  /** `user@host[:port]`; empty when the connection is gone */
  target: string
  gone: boolean
}

const targetOf = (c: Pick<Entry, 'user' | 'host' | 'port'>) => `${c.user ? `${c.user}@` : ''}${c.host}${c.port ? `:${c.port}` : ''}`

/** How a remote origin reads: `lab` and `oracle@dbhost:2200` of the connection, else its id with `gone`. */
export function originLabel(remote: RemoteRef, entries: readonly Pick<Entry, 'id' | 'name' | 'user' | 'host' | 'port'>[]): OriginLabel {
  const c = entries.find((e) => e.id === remote.connection)
  return c ? { name: c.name, target: targetOf(c), gone: false } : { name: remote.connection, target: '', gone: true }
}

/** The tooltip lines of a remote set: the connection (and its address), then the remote paths. */
export function remoteTooltip(label: OriginLabel, paths: readonly string[]): string[] {
  return [label.target ? `${label.name} (${label.target})` : `${label.name} (connection removed)`, ...paths]
}

/** The recent list's second line for a remote set: `lab · /u01/…/trace` (the folder of a single file, the count of a set). */
export function remoteSummary(label: OriginLabel, paths: readonly string[], files?: number): string {
  const folder = (p: string) => p.replace(/\/+$/, '').replace(/\/[^/]*$/, '') || '/'
  if (paths.length === 1) return `${label.name} · ${paths[0]}`
  const n = files ?? paths.length
  return `${label.name} · ${n} file${n === 1 ? '' : 's'} in ${folder(paths[0])}`
}

// ---- local copies back to remote paths ---------------------------------------------------------------------------------------

const dirOf = (p: string) => {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return i < 0 ? '' : p.slice(0, i)
}
const baseOf = (p: string) => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1)

/**
 * The remote path of a file of a remote session. The session's `paths` are the local copies of `remote.paths`, in request order;
 * a file the session also holds (a chain part copied next to its first file) shares the folder of its copy, so it is
 * the remote folder of that copy plus its own name. Anything else (not a copy of this session) is returned as it is.
 */
export function remotePathOf(local: string, info: Pick<SessionInfo, 'paths' | 'remote'>): string {
  const r = info.remote
  if (!r) return local
  const at = info.paths.indexOf(local)
  if (at >= 0 && at < r.paths.length) return r.paths[at]
  const dir = dirOf(local)
  const i = info.paths.findIndex((p) => dirOf(p) === dir)
  if (i >= 0 && i < r.paths.length) return `${dirOf(r.paths[i]).replace(/\/+$/, '')}/${baseOf(local)}`
  return local
}

/** The files of a session as the tab keeps them: for a remote session each file under its remote path (the cache copy is not what the user knows). */
export function filesOf(info: Pick<SessionInfo, 'files' | 'paths' | 'remote'>): FileInfo[] {
  const files = info.files ?? []
  return info.remote ? files.map((f) => ({ ...f, path: remotePathOf(f.path, info) })) : files
}

// ---- lines of the paths box --------------------------------------------------------------------------------------------------

/** A remote file named in a line: the ssh target and the absolute path on the host. */
export interface RemoteSpec {
  user: string
  host: string
  /** 0 when the line names none (the default port, or the connection's) */
  port: number
  path: string
}

/** `user@host[:port]`, as the Connections page writes an address. */
export const specTarget = (s: Pick<RemoteSpec, 'user' | 'host' | 'port'>) => targetOf(s)

/** The scp form of a spec, which the line was (an IPv6 host in brackets). */
export function specText(s: RemoteSpec): string {
  const host = s.host.includes(':') ? `[${s.host}]` : s.host
  return `${s.user}@${host}${s.port ? `:${s.port}` : ''}:${s.path}`
}

/** What a line is: not a remote file (`null`), a remote file, or a line with that form that cannot be used. */
export type SpecResult = { spec: RemoteSpec } | { error: string } | null

/**
 * Reads a line of the paths box as a remote file, the way the command line does (`remote.ParseFileSpec`, `internal/remote/filespec.go`):
 * `user@host[:port]:/abs/path` (an IPv6 host in brackets) or `ssh://user@host[:port]/abs/path` (the path percent-decoded). The user and an
 * absolute path are required, so `C:/x.trc`, `dir/a@b:c` and the target alone are not remote files (null). A line that has the form but
 * cannot be used (a bad port, a password or a query in the URL) is an error.
 */
export function parseRemoteSpec(arg: string): SpecResult {
  if (arg.length >= 6 && arg.slice(0, 6).toLowerCase() === 'ssh://') return parseURL(arg)
  return parseSCP(arg)
}

function build(arg: string, user: string, host: string, port: string, path: string): SpecResult {
  let n = 0
  if (port !== '') {
    n = /^\d+$/.test(port) ? Number(port) : 0
    if (!(n > 0 && n <= 65535)) return { error: `${arg}: bad port ${JSON.stringify(port)}` }
  }
  if (!host) return { error: `${arg}: no host` }
  for (const s of [host, user]) if (s.startsWith('-') || /[ \t\r\n'"\\@/]/.test(s)) return { error: `${arg}: bad host or user ${JSON.stringify(s)}` }
  if (/[\0\r\n]/.test(path)) return { error: `${arg}: bad character in the path` }
  return { spec: { user, host, port: n, path } }
}

function parseSCP(arg: string): SpecResult {
  const at = arg.indexOf('@')
  if (at <= 0) return null
  const user = arg.slice(0, at)
  let rest = arg.slice(at + 1)
  if (/[:/\\ \t\r\n]/.test(user)) return null
  let host: string
  if (rest.startsWith('[')) {
    const j = rest.indexOf(']')
    if (j < 0) return null
    host = rest.slice(1, j)
    rest = rest.slice(j + 1)
  } else {
    const k = rest.indexOf(':')
    if (k <= 0) return null
    host = rest.slice(0, k)
    rest = rest.slice(k)
  }
  if (!host || !rest.startsWith(':')) return null
  rest = rest.slice(1)
  let port = ''
  if (!rest.startsWith('/')) { // user@host:port:/path
    const p = rest.indexOf(':')
    if (p <= 0 || !rest.slice(p + 1).startsWith('/') || !/^\d+$/.test(rest.slice(0, p))) return null
    port = rest.slice(0, p)
    rest = rest.slice(p + 1)
  }
  return build(arg, user, host, port, rest)
}

function parseURL(arg: string): SpecResult {
  const rest = arg.slice(6)
  const slash = rest.indexOf('/')
  const authority = slash < 0 ? rest : rest.slice(0, slash)
  const rawPath = slash < 0 ? '' : rest.slice(slash)
  const at = authority.lastIndexOf('@')
  const userinfo = at < 0 ? '' : authority.slice(0, at)
  if (userinfo === '' || userinfo.startsWith(':')) return { error: `${arg}: want ssh://user@host[:port]/absolute/path (the user is required)` }
  if (userinfo.includes(':')) return { error: `${arg}: a password is never part of an argument (it is asked when needed)` }
  let hostport = authority.slice(at + 1)
  let host: string
  let port = ''
  if (hostport.startsWith('[')) {
    const j = hostport.indexOf(']')
    if (j < 0) return { error: `${arg}: no host` }
    host = hostport.slice(1, j)
    hostport = hostport.slice(j + 1)
    if (hostport.startsWith(':')) port = hostport.slice(1)
    else if (hostport !== '') return { error: `${arg}: no host` }
  } else {
    const c = hostport.lastIndexOf(':')
    host = c < 0 ? hostport : hostport.slice(0, c)
    port = c < 0 ? '' : hostport.slice(c + 1)
  }
  if (host === '') return { error: `${arg}: no host` }
  if (/[?#]/.test(rawPath)) return { error: `${arg}: a ? or # in the path must be percent-encoded (%3F, %23)` }
  if (!rawPath.startsWith('/')) return { error: `${arg}: want an absolute path (ssh://user@host/abs/path)` }
  let path: string
  try {
    path = decodeURIComponent(rawPath)
  } catch {
    return { error: `${arg}: invalid URL escape` }
  }
  return build(arg, userinfo, host, port, path)
}

/** The ssh connections that a spec names: the same user and host (case-insensitive), and the same port (0 is 22: the default). */
export function connectionsFor(spec: RemoteSpec, entries: readonly Entry[]): Entry[] {
  return entries.filter((e) => e.kind === 'ssh' && e.user === spec.user && e.host.toLowerCase() === spec.host.toLowerCase() && (e.port || 22) === (spec.port || 22))
}

/** What a paste means: the local lines, the remote files by the connection that reaches them, and what cannot be opened. */
export interface Pasted {
  local: string[]
  /** one tab each, in the order the connections first appear */
  remote: { connection: Entry; paths: string[] }[]
  /** remote files no connection reaches, by `user@host[:port]`, to offer adding the connection */
  unmatched: { spec: RemoteSpec; lines: string[] }[]
  /** lines with the form of a remote file that cannot be used, with why */
  errors: { line: string; message: string }[]
}

/** Splits the lines of the paths box into local paths and remote files. A remote file that appears twice for one connection is opened once. */
export function splitPasted(lines: readonly string[], entries: readonly Entry[]): Pasted {
  const out: Pasted = { local: [], remote: [], unmatched: [], errors: [] }
  for (const line of lines) {
    const r = parseRemoteSpec(line)
    if (!r) {
      out.local.push(line)
      continue
    }
    if ('error' in r) {
      out.errors.push({ line, message: r.error })
      continue
    }
    const c = connectionsFor(r.spec, entries)[0]
    if (!c) {
      const key = specTarget(r.spec)
      const u = out.unmatched.find((x) => specTarget(x.spec) === key)
      if (u) u.lines.push(line)
      else out.unmatched.push({ spec: r.spec, lines: [line] })
      continue
    }
    const g = out.remote.find((x) => x.connection.id === c.id)
    if (!g) out.remote.push({ connection: c, paths: [r.spec.path] })
    else if (!g.paths.includes(r.spec.path)) g.paths.push(r.spec.path)
  }
  return out
}
