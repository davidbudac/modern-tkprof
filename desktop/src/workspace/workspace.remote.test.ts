/** Trace sets on an ssh host (docs/REMOTE.md § Remote inputs): identity, restore, the open through the connections, failures. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TraceDoc } from '@lib'
import type { ApiClient } from '@lib/data/client'
import { EngineEvents } from '../engine'
import { Workspace, keepValid, setKey, type RemoteSupport, type TraceSet } from './workspace'
import { noteOpened } from '../platform'

const kv = vi.hoisted(() => new Map<string, unknown>())
vi.mock('../platform', () => ({
  logInfo: vi.fn(),
  noteOpened: vi.fn(),
  openKV: async () => ({ get: async (k: string) => kv.get(k), set: async (k: string, v: unknown) => { kv.set(k, v) }, delete: async (k: string) => { kv.delete(k) }, keys: async () => [...kv.keys()] }),
}))
vi.mock('@lib', async (original) => ({
  ...await original<typeof import('@lib')>(),
  fromRaw: async () => {
    const doc = { statements: [], events: [], cursors: [], contexts: [], file: {} } as unknown as TraceDoc
    return { doc, compare: { a: doc, b: doc, diff: { statements: [], events: [], totals: [] } } }
  },
}))

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }

const CACHE = '/cache/remote/lab/0123456789ab'
const remote = { connection: 'lab' }
const set = (paths: string[], r: { connection: string } | null = remote): TraceSet => ({ paths, options: { binds: 'keep' }, ...(r ? { remote: r } : null) })

/** An engine that records the calls the workspace makes and answers an open of a remote set the way the engine does (copies named, no identity yet). */
function engine() {
  const calls: { path: string; method: string; body?: unknown }[] = []
  const sessions = new Map<string, Record<string, unknown>>()
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ path, method, body })
    if (method === 'POST' && path === '/engine/sessions') {
      const id = `s${sessions.size + 1}`
      const rem = body.remote as { connection: string } | undefined
      const paths = rem ? (body.paths as string[]).map((p) => `${CACHE}/${p.split('/').pop()}`) : body.paths
      const info = { id, state: 'opening', paths, ...(rem ? { remote: { connection: rem.connection, paths: body.paths }, identity: '' } : null) }
      sessions.set(id, info)
      return json({ session: info, job: { id: `j-${id}` } }, 202)
    }
    const m = /^\/engine\/sessions\/([^/]+)$/.exec(path)
    if (m) return json(sessions.get(decodeURIComponent(m[1])) ?? { id: m[1], state: 'opening', paths: [] })
    return json({})
  })
  return { calls, sessions, fetch, client: { base: '', fetch } as unknown as ApiClient }
}

/** The connections' side: runs `fn` on the client the engine gave, or fails when the connection is not in `known`. */
function support(known: string[]) {
  const runs: { connection: string; client: ApiClient }[] = []
  const s: RemoteSupport = {
    run: async (client, connection, fn) => {
      runs.push({ connection, client })
      if (!known.includes(connection)) throw new Error(`The connection "${connection}" was removed.`)
      return fn(client)
    },
    describe: (c) => (known.includes(c) ? c.toUpperCase() : undefined),
  }
  return { s, runs, known }
}

let globalFetch: ReturnType<typeof vi.fn>
beforeEach(() => {
  kv.clear()
  vi.mocked(noteOpened).mockClear()
  // the document of a session: the page reads `GET /s/<id>/api/doc` itself (fromRaw is mocked)
  globalFetch = vi.fn(async () => json({}, 200, { 'X-Rev': '1' }))
  vi.stubGlobal('fetch', globalFetch)
})
afterEach(() => { vi.unstubAllGlobals() })

describe('the identity of a set', () => {
  it('keeps the key of a local set as it was, and tells remote sets apart by connection', () => {
    const local = set(['/u01/a.trc'], null)
    // the literal is what an earlier build wrote: a change here would make every open tab and Recent entry a new set
    expect(setKey(local)).toBe('[["/u01/a.trc"],"keep","",false]')
    const lab = set(['/u01/a.trc'], { connection: 'lab' })
    const prod = set(['/u01/a.trc'], { connection: 'prod' })
    expect(new Set([setKey(local), setKey(lab), setKey(prod)]).size).toBe(3)
    expect(setKey(lab)).toBe(setKey(set(['/u01/a.trc'], { connection: 'lab' })))
  })

  it('shows the tab that already has the same remote set, and opens a second one for the same paths on another connection or locally', () => {
    const ws = new Workspace()
    const a = ws.open(set(['/u01/a.trc'], { connection: 'lab' }))
    expect(ws.openOrShow(set(['/u01/a.trc'], { connection: 'lab' }))).toBe(a)
    const b = ws.openOrShow(set(['/u01/a.trc'], { connection: 'prod' }))
    const c = ws.openOrShow(set(['/u01/a.trc'], null))
    expect(new Set([a, b, c]).size).toBe(3)
    expect(ws.getSnapshot().recent.map((r) => r.set.remote?.connection)).toEqual([undefined, 'prod', 'lab'])
  })

  it('keeps a remote set in the stored tabs and Recent, and an old file without the field loads as it was', async () => {
    const first = new Workspace()
    first.open(set(['/u01/a.trc'], { connection: 'lab' }))
    first.open(set(['/t/b.trc'], null))
    await flush()
    const stored = (kv.get('open') as { set: TraceSet }[]).map((o) => o.set)
    expect(stored[0]).toEqual({ paths: ['/u01/a.trc'], options: { binds: 'keep' }, remote: { connection: 'lab' } })
    expect('remote' in stored[1]).toBe(false)
    expect((kv.get('recent') as { set: TraceSet }[]).map((r) => r.set.remote?.connection)).toEqual([undefined, 'lab'])

    // workspace.json as an earlier build wrote it: no `remote` anywhere
    kv.clear()
    kv.set('open', [{ title: 'a.trc', set: { paths: ['/t/a.trc'], options: { binds: 'keep' } } }])
    kv.set('recent', [{ title: 'a.trc', set: { paths: ['/t/a.trc'], options: { binds: 'keep' } }, at: '2026-12-01T10:00:00Z' }])
    const ws = new Workspace()
    await ws.restore({ startEmpty: false })
    expect(ws.getSnapshot().tabs.map((t) => t.set)).toEqual([{ paths: ['/t/a.trc'], options: { binds: 'keep' } }])
    expect(ws.getSnapshot().recent.map((r) => r.set)).toEqual([{ paths: ['/t/a.trc'], options: { binds: 'keep' } }])
  })

  it('drops stored entries whose remote is not a connection id', () => {
    // stored entries are read from a file: any shape can come back
    const e = (r?: unknown) => ({ set: { paths: ['/a.trc'], options: { binds: 'keep' }, ...(r === undefined ? null : { remote: r }) } as unknown as TraceSet })
    const kept = keepValid([e(), e({ connection: 'lab' }), e('lab'), e({}), e({ connection: '' }), e(null), e({ connection: 4 }), { set: { paths: [], options: { binds: 'keep' } } as TraceSet }, { set: undefined } as never])
    expect(kept.map((k) => k.set.remote?.connection)).toEqual([undefined, 'lab'])
  })
})

describe('opening a remote set', () => {
  it('goes through the connections: the connection is registered on the engine, then the engine is asked to copy and open', async () => {
    const eng = engine()
    const sup = support(['lab'])
    const ws = new Workspace()
    ws.connectRemote(sup.s)
    ws.bind({ client: eng.client, addr: 'first', token: 't' })
    const key = ws.open({ paths: ['/u01/a.trc', '/u01/b.trc'], options: { binds: 'keep', salt: 's1' }, remote })
    await flush()
    expect(sup.runs).toEqual([{ connection: 'lab', client: eng.client }])
    const post = eng.calls.find((c) => c.method === 'POST' && c.path === '/engine/sessions')!
    expect(post.body).toEqual({ paths: ['/u01/a.trc', '/u01/b.trc'], remote: { connection: 'lab' }, options: expect.objectContaining({ binds: 'keep' }) })
    const t = ws.tab(key)!
    expect(t.sessionId).toBe('s1')
    expect(t.state).toBe('opening') // the copy runs
    expect(t.set.remote).toEqual(remote)
    expect(noteOpened).not.toHaveBeenCalled() // the dialogs' folder memory is about this machine's folders
  })

  it('a local set is opened as it was: no remote, no connections', async () => {
    const eng = engine()
    const sup = support(['lab'])
    const ws = new Workspace()
    ws.connectRemote(sup.s)
    ws.bind({ client: eng.client, addr: 'first', token: 't' })
    ws.open(set(['/t/a.trc'], null))
    await flush()
    expect(sup.runs).toEqual([])
    expect(eng.calls.find((c) => c.method === 'POST')!.body).toEqual({ paths: ['/t/a.trc'], options: expect.objectContaining({ binds: 'keep' }) })
  })

  it('a restore at start waits for the connections, then opens (the connections load after the workspace)', async () => {
    kv.set('open', [{ title: 'a.trc', set: set(['/u01/a.trc']) }, { title: 'b.trc', set: set(['/t/b.trc'], null) }])
    kv.set('active', 0)
    const eng = engine()
    const ws = new Workspace()
    ws.bind({ client: eng.client, addr: 'first', token: 't' })
    await ws.restore({ startEmpty: false })
    await flush()
    // the local tab does not wait; the remote one has asked the engine for nothing yet
    expect(eng.calls.filter((c) => c.method === 'POST').map((c) => (c.body as { paths: string[] }).paths)).toEqual([['/t/b.trc']])
    expect(ws.getSnapshot().tabs[0].state).toBe('opening')
    const sup = support(['lab'])
    ws.connectRemote(sup.s)
    await flush()
    const posts = eng.calls.filter((c) => c.method === 'POST')
    expect(posts.map((c) => (c.body as { paths: string[] }).paths)).toEqual([['/t/b.trc'], ['/u01/a.trc']])
    expect(posts[0].body).not.toHaveProperty('remote')
    expect(posts[1].body).toMatchObject({ remote: { connection: 'lab' } })
    expect(sup.runs.map((r) => r.connection)).toEqual(['lab'])
  })

  it('a connection that was removed fails the tab plainly, and Open again tries once more (the connection added back)', async () => {
    const eng = engine()
    const sup = support([])
    const ws = new Workspace()
    ws.connectRemote(sup.s)
    ws.bind({ client: eng.client, addr: 'first', token: 't' })
    const key = ws.open(set(['/u01/a.trc']))
    await flush()
    let t = ws.tab(key)!
    expect(t.state).toBe('failed')
    expect(t.error).toBe('The connection "lab" was removed.')
    expect(eng.calls.filter((c) => c.method === 'POST')).toEqual([]) // nothing reached the engine
    sup.known.push('lab')
    ws.retry(key)
    await flush()
    t = ws.tab(key)!
    expect(t.state).toBe('opening')
    expect(t.sessionId).toBe('s1')
    expect(sup.runs).toHaveLength(2)
  })

  it('a restarted engine (a new address or token) gets the connection registered again before the set is opened on it', async () => {
    const first = engine()
    const sup = support(['lab'])
    const ws = new Workspace()
    ws.connectRemote(sup.s)
    ws.bind({ client: first.client, addr: 'first', token: 't' })
    ws.open(set(['/u01/a.trc']))
    await flush()
    expect(sup.runs.map((r) => r.client)).toEqual([first.client])
    const second = engine()
    ws.bind({ client: second.client, addr: 'second', token: 't2' })
    await flush()
    expect(sup.runs.map((r) => r.client)).toEqual([first.client, second.client])
    expect(second.calls.find((c) => c.method === 'POST')?.body).toMatchObject({ paths: ['/u01/a.trc'], remote: { connection: 'lab' } })
  })

  it('reads the session before its document when it is ready: the copy decides its identity and files', async () => {
    const eng = engine()
    const events = new EngineEvents()
    const sup = support(['lab'])
    const ws = new Workspace()
    ws.connectRemote(sup.s)
    ws.attach(events)
    ws.bind({ client: eng.client, addr: 'first', token: 't' })
    const key = ws.open(set(['/u01/a.trc']))
    await flush()
    // the engine has copied the file: identity and files are known now, not in the answer to the open
    eng.sessions.set('s1', {
      id: 's1', state: 'ready', rev: 1, identity: 'id-1', paths: [`${CACHE}/a.trc`], remote: { connection: 'lab', paths: ['/u01/a.trc'] },
      files: [{ path: `${CACHE}/a.trc`, size: 10, modified: '' }, { path: `${CACHE}/a_ora_9.trc`, size: 5, modified: '' }],
    })
    const before = eng.calls.length
    events.emit('session', { id: 's1', state: 'ready', rev: 1 } as never)
    await flush()
    expect(eng.calls.slice(before).map((c) => `${c.method} ${c.path}`)).toEqual(['GET /engine/sessions/s1'])
    const docs = globalFetch.mock.calls.map((c) => String(c[0]))
    expect(docs.some((u) => u.endsWith('/s/s1/api/doc'))).toBe(true)
    const t = ws.tab(key)!
    expect(t.identity).toBe('id-1')
    expect(t.state).toBe('ready')
    // the tab knows its files by their remote paths, not by the cache copies
    expect(t.files.map((f) => f.path)).toEqual(['/u01/a.trc', '/u01/a_ora_9.trc'])
    expect(t.dirs).toEqual([])
  })

  it('a chosen remote file listing is not a local folder: Open from Recent opens it without listing folders on the engine', async () => {
    const eng = engine()
    const ws = new Workspace()
    ws.connectRemote(support(['lab']).s)
    ws.bind({ client: eng.client, addr: 'first', token: 't' })
    await ws.openOrPick(set(['/u01/trace']))
    await flush()
    expect(eng.calls.some((c) => c.path === '/engine/files')).toBe(false)
    expect(ws.getSnapshot().pick).toBeNull()
    expect(ws.getSnapshot().tabs).toHaveLength(1)
    expect(noteOpened).not.toHaveBeenCalled()
  })

  it('another view of a file of a remote tab is a remote set of the same connection', () => {
    const ws = new Workspace()
    const key = ws.open(set(['/u01/a.trc']))
    const dump = ws.openAs(key, 'diag')
    expect(dump).not.toBeNull()
    expect(ws.tab(dump!)!.set).toMatchObject({ paths: ['/u01/a.trc'], remote, options: { view: 'diag' } })
    // the same file on another connection is not the tab the view is taken for
    const other = ws.open(set(['/u01/a.trc'], { connection: 'prod' }))
    expect(ws.openAs(other, 'diag')).not.toBe(dump)
  })

  it('names the connection first when comparing remote tabs', () => {
    const ws = new Workspace()
    ws.connectRemote(support(['lab']).s)
    expect(ws.originText(set(['/u01/a.trc', '/u01/b.trc']))).toBe('LAB: /u01/a.trc, /u01/b.trc')
    expect(ws.originText(set(['/t/a.trc'], null))).toBe('/t/a.trc')
    expect(ws.originText(set(['/u01/a.trc'], { connection: 'gone' }))).toBe('gone: /u01/a.trc')
  })
})

describe('the picker of an ssh host', () => {
  it('is shown on the open screen with its options and ends with closePick', () => {
    const ws = new Workspace()
    ws.startRemotePick({ binds: 'keep', salt: 'x' })
    const s = ws.getSnapshot()
    expect(s.route).toEqual({ kind: 'open' })
    expect(s.remotePick).toMatchObject({ options: { binds: 'keep', salt: 'x' } })
    ws.closePick()
    expect(ws.getSnapshot().remotePick).toBeNull()
  })
})

describe('a remote tab opened from its copies because the host was unreachable', () => {
  const when = '2026-12-21T13:03:09Z'
  /** the engine's session once it has found the host unreachable (`remote.offline`, the oldest copy's time, the error) */
  const offlineInfo = (id: string) => ({
    id, state: 'ready', rev: 1, identity: 'id-1', paths: [`${CACHE}/a.trc`], files: [{ path: `${CACHE}/a.trc`, size: 10, modified: '' }],
    remote: { connection: 'lab', paths: ['/u01/a.trc'], offline: true, copiedAt: when, offlineError: 'ssh: connect to host lab port 22: Connection refused' },
  })
  const onlineInfo = (id: string) => ({ ...offlineInfo(id), remote: { connection: 'lab', paths: ['/u01/a.trc'] } })

  async function opened() {
    const eng = engine()
    const events = new EngineEvents()
    const ws = new Workspace()
    ws.connectRemote(support(['lab']).s)
    ws.attach(events)
    ws.bind({ client: eng.client, addr: 'first', token: 't' })
    const key = ws.open(set(['/u01/a.trc']))
    await flush()
    return { eng, events, ws, key }
  }

  it('keeps the offline state of the session on the tab, with when the copy was made and why', async () => {
    const { eng, events, ws, key } = await opened()
    expect(ws.tab(key)!.offline).toBeUndefined() // still copying: the session does not say yet
    eng.sessions.set('s1', offlineInfo('s1'))
    events.emit('session', { id: 's1', state: 'ready', rev: 1 } as never)
    await flush()
    const t = ws.tab(key)!
    expect(t.state).toBe('ready')
    expect(t.offline).toEqual({ copiedAt: when, error: 'ssh: connect to host lab port 22: Connection refused' })
    expect(t.set.remote).toEqual(remote) // the origin is still the host: the tab is saved and restored as a remote tab
    expect((kv.get('open') as { set: TraceSet; offline?: unknown }[])[0]).not.toHaveProperty('offline') // not stored: a restart asks the host again
  })

  it('a restore with the host away opens its tabs through the engine like any other, with no prompt of its own', async () => {
    kv.set('open', [{ title: 'a.trc', set: set(['/u01/a.trc']) }])
    kv.set('active', 0)
    const eng = engine()
    const sup = support(['lab'])
    const events = new EngineEvents()
    const ws = new Workspace()
    ws.attach(events)
    ws.bind({ client: eng.client, addr: 'first', token: 't' })
    await ws.restore({ startEmpty: false })
    ws.connectRemote(sup.s)
    await flush()
    // the connection is registered and the set posted; the engine finds the host away and answers with the copies. Nothing else is asked of the host or the user
    expect(eng.calls.map((c) => `${c.method} ${c.path}`).filter((c) => !c.startsWith('GET'))).toEqual(['POST /engine/sessions'])
    eng.sessions.set('s1', offlineInfo('s1'))
    events.emit('session', { id: 's1', state: 'ready', rev: 1 } as never)
    await flush()
    expect(ws.getSnapshot().tabs.map((t) => [t.state, !!t.offline])).toEqual([['ready', true]])
  })

  it('Try the host again opens the set again, keeps the copy on screen meanwhile and closes the replaced session once the new one is in', async () => {
    const { eng, events, ws, key } = await opened()
    eng.sessions.set('s1', offlineInfo('s1'))
    events.emit('session', { id: 's1', state: 'ready', rev: 1 } as never)
    await flush()
    const before = ws.tab(key)!
    expect(before.session).not.toBeNull()
    ws.tryHost(key)
    await flush()
    let t = ws.tab(key)!
    expect(t.state).toBe('opening')
    expect(t.session).toBe(before.session) // the views stay
    expect(t.sessionId).toBe('s2')
    expect(eng.calls.filter((c) => c.method === 'POST' && c.path === '/engine/sessions')).toHaveLength(2)
    expect(eng.calls.some((c) => c.method === 'DELETE')).toBe(false) // the old session is still what the views read
    // the host answered this time: the session is not offline
    eng.sessions.set('s2', onlineInfo('s2'))
    events.emit('session', { id: 's2', state: 'ready', rev: 1 } as never)
    await flush()
    t = ws.tab(key)!
    expect(t.state).toBe('ready')
    expect(t.offline).toBeUndefined()
    expect(eng.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/engine/sessions/s1'])
  })

  it('Try the host again with the host still away gives the same copies, and does nothing for a tab that is not offline or still opening', async () => {
    const { eng, events, ws, key } = await opened()
    ws.tryHost(key) // still copying
    await flush()
    expect(eng.calls.filter((c) => c.method === 'POST')).toHaveLength(1)
    eng.sessions.set('s1', onlineInfo('s1'))
    events.emit('session', { id: 's1', state: 'ready', rev: 1 } as never)
    await flush()
    ws.tryHost(key) // opened from the host
    await flush()
    expect(eng.calls.filter((c) => c.method === 'POST')).toHaveLength(1)
    const local = ws.open(set(['/t/a.trc'], null))
    ws.tryHost(local)
    expect(eng.calls.filter((c) => c.method === 'POST' && (c.body as { paths: string[] }).paths[0] === '/t/a.trc').length).toBeLessThanOrEqual(1)
  })

  it('closing the tab closes the session a try left behind as well', async () => {
    const { eng, events, ws, key } = await opened()
    eng.sessions.set('s1', offlineInfo('s1'))
    events.emit('session', { id: 's1', state: 'ready', rev: 1 } as never)
    await flush()
    ws.tryHost(key)
    await flush()
    ws.close(key)
    await flush()
    expect(eng.calls.filter((c) => c.method === 'DELETE').map((c) => c.path).sort()).toEqual(['/engine/sessions/s1', '/engine/sessions/s2'])
  })
})
