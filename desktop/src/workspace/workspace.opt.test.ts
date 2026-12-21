import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSession, type TraceDoc } from '@lib'
import { Workspace, canCompare, type Tab } from './workspace'

const kv = vi.hoisted(() => new Map<string, unknown>())
vi.mock('../platform', () => ({
  logInfo: vi.fn(),
  openKV: async () => ({ get: async (k: string) => kv.get(k), set: async (k: string, v: unknown) => { kv.set(k, v) }, delete: async (k: string) => { kv.delete(k) }, keys: async () => [...kv.keys()] }),
}))
// the document the engine serves is the JSON itself: tests put the fields the workspace reads in it
vi.mock('@lib', async (original) => ({
  ...(await original<typeof import('@lib')>()),
  fromRaw: async (raw: unknown) => ({ doc: raw as TraceDoc, compare: null }),
}))

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const dumps = [{ idx: 0, sqlId: 'aaa' }, { idx: 1, sqlId: 'bbb' }, { idx: 2, sqlId: 'aaa' }]
const optDoc = { statements: [], events: [], cursors: [], contexts: [], file: {}, opt: { file: { name: 'o.trc', lines: 100, dumps } } }
const plainDoc = (...ids: string[]) => ({ statements: ids.map((sqlId) => ({ sqlId })), events: [], cursors: [], contexts: [], file: {} })

beforeEach(() => { kv.clear() })
afterEach(() => { vi.unstubAllGlobals() })

const opts = { binds: 'keep' } as const

/** An engine that opens every session at once; `kinds` says which paths are 10053 files; `docs` the document of each path. */
function engine(docs: Record<string, unknown>, how: { refuseFollow?: boolean; held?: (paths: string[]) => string[] } = {}) {
  const sessions = new Map<string, { id: string; paths: string[] }>()
  const posts: { paths: string[]; follow?: boolean }[] = []
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'POST' && path === '/engine/sessions') {
      const body = JSON.parse(String(init.body)) as { paths: string[]; options?: { follow?: boolean } }
      const paths = body.paths
      posts.push({ paths, follow: body.options?.follow })
      if (how.refuseFollow && body.options?.follow) {
        return json({ error: { code: 'bad_request', message: `follow: ${paths[0]} is a 10053 file (optimizer trace); it cannot be followed live: open it without follow` } }, 400)
      }
      const id = `s-${paths[0]}`
      sessions.set(id, { id, paths })
      return json({ session: { id, state: 'opening', paths }, job: { id: `j-${id}` } }, 202)
    }
    const m = /^\/engine\/sessions\/([^/]+)$/.exec(path)
    if (m) {
      const s = sessions.get(decodeURIComponent(m[1]))!
      const isOpt = !!(docs[s.paths[0]] as { opt?: unknown }).opt
      const dump = (docs[s.paths[0]] as { dump?: { sqlIds?: string[]; sessions?: string[] } }).dump
      return json({ id: s.id, state: 'ready', rev: 1, paths: s.paths, identity: `id-${s.paths[0]}`, hit: false, files: (how.held ? how.held(s.paths) : []).map((p) => ({ path: p, name: p })), ...(isOpt ? { optSqlIds: ['aaa', 'bbb'] } : null), ...(dump ? { view: 'diag', diagSqlIds: dump.sqlIds ?? [], diagSessions: dump.sessions ?? [] } : null) })
    }
    return json({})
  })
  // a session's own routes (`http://addr/s/{id}/api/doc`) go through the global fetch
  vi.stubGlobal('fetch', async (url: string) => {
    const d = /\/s\/([^/]+)\/api\/doc$/.exec(String(url))
    if (d) return new Response(JSON.stringify(docs[sessions.get(decodeURIComponent(d[1]))!.paths[0]]), { headers: { 'content-type': 'application/json', 'X-Rev': '1' } })
    // a dump session's search: the first line that names the key
    if (/\/s\/[^/]+\/api\/search\?/.test(String(url))) return new Response('{"line":7,"col":0,"text":"x"}\n{"done":true,"scanned":9,"truncated":true}\n', { headers: { 'content-type': 'application/x-ndjson' } })
    return json({}, 404)
  })
  return { fetch, sessions, posts }
}

async function settle() { for (let i = 0; i < 60; i++) await Promise.resolve() }

describe('opening several files at once', () => {
  const peeks: Record<string, { kind: string }> = { 'a.trc': { kind: '10046' }, 'b.trc': { kind: '10053' }, 'c.trc': { kind: 'both' }, 'd.trc': { kind: '10053' } }

  it('opens the 10046 files as one set and each 10053 file as a tab of its own, labelled, the set shown', () => {
    const ws = new Workspace()
    const keys = ws.openSplit(['a.trc', 'b.trc', 'c.trc', 'd.trc'], (p) => peeks[p], { binds: 'keep', follow: true })
    const tabs = ws.getSnapshot().tabs
    expect(tabs.map((t) => [t.set.paths, t.kind])).toEqual([[['a.trc', 'c.trc'], undefined], [['b.trc'], '10053'], [['d.trc'], '10053']])
    expect(tabs.map((t) => t.set.options.follow)).toEqual([undefined, undefined, undefined]) // follow is one live 10046 file
    expect(ws.getSnapshot().route).toEqual({ kind: 'tab', key: keys[0] })
    expect(ws.getSnapshot().recent.map((r) => [r.set.paths, r.kind])).toEqual([[['d.trc'], '10053'], [['b.trc'], '10053'], [['a.trc', 'c.trc'], undefined]])
  })

  it('shows the first optimizer trace when there is no 10046 file, and keeps follow for a lone 10046 file', () => {
    const ws = new Workspace()
    const keys = ws.openSplit(['b.trc', 'd.trc'], (p) => peeks[p], opts)
    expect(ws.getSnapshot().route).toEqual({ kind: 'tab', key: keys[0] })
    const one = new Workspace()
    one.openSplit(['a.trc', 'b.trc'], (p) => peeks[p], { binds: 'keep', follow: true })
    expect(one.getSnapshot().tabs.map((t) => !!t.set.options.follow)).toEqual([true, false])
  })

  it('opens files nobody peeked as one set, as before', () => {
    const ws = new Workspace()
    ws.openSplit(['a.trc', 'b.trc'], () => undefined, opts)
    expect(ws.getSnapshot().tabs.map((t) => t.set.paths)).toEqual([['a.trc', 'b.trc']])
  })
})

describe('a 10053 tab', () => {
  it('is known from the session and the document, is not offered to Compare, and is kept in workspace.json and the recent list', async () => {
    const ws = new Workspace()
    const e = engine({ 'o.trc': optDoc, 'p.trc': plainDoc('q1') })
    ws.bind({ client: { base: '', fetch: e.fetch } as never, addr: 'a', token: 't' })
    const o = ws.open({ paths: ['o.trc'], options: opts })
    const p = ws.open({ paths: ['p.trc'], options: opts })
    await settle()
    expect(ws.tab(o)).toMatchObject({ kind: '10053', optSqlIds: ['aaa', 'bbb'], state: 'ready' })
    expect(ws.tab(p)!.kind).toBeUndefined()
    expect(canCompare(ws.tab(o)!)).toBe(false)
    expect(canCompare(ws.tab(p)!)).toBe(true)
    expect(ws.tab(o)!.session!.store.getState().view).toBe('opt')
    expect(ws.tab(p)!.session!.store.getState().view).toBe('overview')
    expect(ws.getSnapshot().recent.find((r) => r.set.paths[0] === 'o.trc')!.kind).toBe('10053')
    await settle()
    expect((kv.get('open') as { kind?: string }[]).map((t) => t.kind)).toEqual(['10053', undefined])
  })

  it('is restored as a 10053 tab, labelled before its document is in', async () => {
    kv.set('open', [{ title: 'o.trc', set: { paths: ['o.trc'], options: opts }, kind: '10053' }, { title: 'p.trc', set: { paths: ['p.trc'], options: opts } }])
    kv.set('active', 0)
    const ws = new Workspace()
    await ws.restore({ startEmpty: false })
    expect(ws.getSnapshot().tabs.map((t) => [t.title, t.kind, t.state])).toEqual([['o.trc', '10053', 'opening'], ['p.trc', undefined, 'opening']])
    const e = engine({ 'o.trc': optDoc, 'p.trc': plainDoc() })
    ws.bind({ client: { base: '', fetch: e.fetch } as never, addr: 'a', token: 't' })
    await settle()
    expect(ws.getSnapshot().tabs.map((t) => [t.kind, t.state, t.session?.store.getState().view])).toEqual([['10053', 'ready', 'opt'], [undefined, 'ready', 'overview']])
  })
})

describe('the jump between a 10046 tab and a 10053 dump', () => {
  async function two() {
    const ws = new Workspace()
    const e = engine({ 'o.trc': optDoc, 'p.trc': plainDoc('q1', 'aaa'), 'r.trc': plainDoc('aaa') })
    ws.bind({ client: { base: '', fetch: e.fetch } as never, addr: 'a', token: 't' })
    const o = ws.open({ paths: ['o.trc'], options: opts })
    const p = ws.open({ paths: ['p.trc'], options: opts })
    const r = ws.open({ paths: ['r.trc'], options: opts })
    await settle()
    return { ws, o, p, r }
  }

  it('offers the 10053 mark on a statement whose sql_id is among another tab\'s dumps, and opens its first dump', async () => {
    const { ws, o, p } = await two()
    const link = ws.dumpLink(p)
    expect(link.has('aaa')).toBe(true)
    expect(link.has('bbb')).toBe(true)
    expect(link.has('q1')).toBe(false)
    ws.go({ kind: 'tab', key: p })
    link.open('bbb')
    expect(ws.getSnapshot().route).toEqual({ kind: 'tab', key: o })
    expect(ws.tab(o)!.session!.store.getState()).toMatchObject({ view: 'opt', optGo: { dump: 1 } })
    link.open('aaa') // dumped twice: the first
    expect(ws.tab(o)!.session!.store.getState().optGo).toMatchObject({ dump: 0, seq: 2 })
  })

  it('has no mark in the 10053 tab itself, and none for a sql_id no dump has', async () => {
    const { ws, o } = await two()
    expect(ws.dumpLink(o).has('aaa')).toBe(false)
  })

  it('keeps a jump made before the 10053 tab\'s document is in, and opens the dump with it', async () => {
    const ws = new Workspace()
    const e = engine({ 'o.trc': optDoc, 'p.trc': plainDoc('aaa') })
    ws.bind({ client: { base: '', fetch: e.fetch } as never, addr: 'a', token: 't' })
    const p = ws.open({ paths: ['p.trc'], options: opts })
    await settle()
    // the 10053 tab: its session is known (optSqlIds) but its document has not arrived
    const o = ws.open({ paths: ['o.trc'], options: opts }, false, true, undefined, undefined, true, '10053')
    Object.assign(ws.tab(o)!, { optSqlIds: ['aaa', 'bbb'] })
    ws.dumpLink(p).open('bbb')
    expect(ws.tab(o)!.openDump).toBe('bbb')
    expect(ws.getSnapshot().route).toEqual({ kind: 'tab', key: o })
    void (ws as unknown as { start(k: string): Promise<void> }).start(o)
    await settle()
    expect(ws.tab(o)!.session!.store.getState().optGo).toMatchObject({ dump: 1 })
    expect(ws.tab(o)!.openDump).toBeUndefined()
  })

  it('links a dump back to the open 10046 tab that has the statement, selects it, and takes the most recently used of several', async () => {
    const { ws, o, p, r } = await two()
    const link = ws.statementLink(o)
    expect(link.has('aaa')).toBe(true)
    expect(link.has('q1')).toBe(true)
    expect(link.has('zzz')).toBe(false)
    ws.go({ kind: 'tab', key: p })
    ws.go({ kind: 'tab', key: r })
    ws.go({ kind: 'tab', key: o })
    link.open('aaa') // p and r both have it: r was shown last
    expect(ws.getSnapshot().route).toEqual({ kind: 'tab', key: r })
    expect(ws.tab(r)!.session!.store.getState().selection.stmt).toBe(0)
    ws.go({ kind: 'tab', key: p })
    ws.go({ kind: 'tab', key: o })
    link.open('aaa')
    expect(ws.getSnapshot().route).toEqual({ kind: 'tab', key: p })
    expect(ws.tab(p)!.session!.store.getState().selection.stmt).toBe(1)
    expect(ws.tab(p)!.session!.store.getState().view).toBe('statements')
  })
})

describe('the jump between a 10046 tab and a dump tab (the dump reader)', () => {
  const dumpDoc = { statements: [], events: [], cursors: [], contexts: [], file: {}, dump: { sqlIds: ['aaa', 'faaxujvpx61wd'], sessions: ['22.14058', '52.41898'] } }
  const traceDoc = { statements: [{ sqlId: 'q1' }, { sqlId: 'faaxujvpx61wd' }], events: [], cursors: [], contexts: [{ sessionId: '22.14058', id: 4 }, { sessionId: '9.9', id: 7 }], file: {} }
  async function three() {
    const ws = new Workspace()
    const e = engine({ 'd.trc': dumpDoc, 't.trc': traceDoc, 'u.trc': traceDoc })
    ws.bind({ client: { base: '', fetch: e.fetch } as never, addr: 'a', token: 't' })
    const d = ws.open({ paths: ['d.trc'], options: opts }, false, true, undefined, undefined, false, 'dump')
    const t = ws.open({ paths: ['t.trc'], options: opts })
    const u = ws.open({ paths: ['u.trc'], options: opts })
    await settle()
    return { ws, d, t, u }
  }

  it('knows the statements and sessions a dump tab names from the engine\'s session', async () => {
    const { ws, d } = await three()
    expect(ws.tab(d)!.kind).toBe('dump')
    expect(ws.tab(d)!.diagSqlIds).toEqual(['aaa', 'faaxujvpx61wd'])
    expect(ws.tab(d)!.diagSessions).toEqual(['22.14058', '52.41898'])
  })

  it('marks a statement or a session of a SQL trace that a dump tab names, and nothing else', async () => {
    const { ws, t, d } = await three()
    const link = ws.diagLink(t)
    expect(link.has({ sqlId: 'faaxujvpx61wd' })).toBe(true)
    expect(link.has({ session: '22.14058' })).toBe(true)
    expect(link.has({ sqlId: 'q1' })).toBe(false)
    expect(link.has({ session: '9.9' })).toBe(false)
    expect(link.has({ sqlId: '' })).toBe(false)
    expect(ws.diagLink(d).has({ sqlId: 'aaa' })).toBe(false) // a dump tab has no mark of its own
  })

  it('shows the dump tab and asks it to go to the first line that names the statement; for a tab whose text cannot be searched it only shows it', async () => {
    const { ws, t, d } = await three()
    ws.go({ kind: 'tab', key: t })
    ws.diagLink(t).open({ sqlId: 'faaxujvpx61wd' })
    expect(ws.getSnapshot().route).toEqual({ kind: 'tab', key: d })
    await settle()
    expect(ws.tab(d)!.session!.store.getState()).toMatchObject({ view: 'dump', dumpGo: { line: 7, seq: 1 } })
    ws.go({ kind: 'tab', key: t })
    ws.diagLink(t).open({ session: '52.41898' })
    await settle()
    expect(ws.tab(d)!.session!.store.getState().dumpGo).toMatchObject({ line: 7, seq: 2 })
  })

  it('links the dump\'s statement back to the most recently shown SQL trace tab that has it, selecting the statement; a session opens in Sessions narrowed to it', async () => {
    const { ws, d, t, u } = await three()
    const link = ws.traceLink(d)
    expect(link.has({ sqlId: 'faaxujvpx61wd' })).toBe(true)
    expect(link.has({ sqlId: 'aaa' })).toBe(false)
    expect(link.has({ session: '22.14058' })).toBe(true)
    expect(link.has({ session: '52.41898' })).toBe(false)
    ws.go({ kind: 'tab', key: t })
    ws.go({ kind: 'tab', key: u })
    ws.go({ kind: 'tab', key: d })
    link.open({ sqlId: 'faaxujvpx61wd' })
    expect(ws.getSnapshot().route).toEqual({ kind: 'tab', key: u })
    expect(ws.tab(u)!.session!.store.getState().selection.stmt).toBe(1)
    ws.go({ kind: 'tab', key: t })
    ws.go({ kind: 'tab', key: d })
    link.open({ session: '22.14058' })
    expect(ws.getSnapshot().route).toEqual({ kind: 'tab', key: t })
    expect(ws.tab(t)!.session!.store.getState().contexts).toEqual(new Set([4]))
  })

  it('has no link back in a SQL trace tab, and a dump tab is not a candidate for one', async () => {
    const { ws, t, d } = await three()
    expect(ws.traceLink(t).has({ sqlId: 'q1' })).toBe(true) // another trace tab has it
    expect(ws.traceLink(d).has({ sqlId: 'q1' })).toBe(true)
    const only = new Workspace()
    const e = engine({ 'd.trc': dumpDoc })
    only.bind({ client: { base: '', fetch: e.fetch } as never, addr: 'a', token: 't' })
    const k = only.open({ paths: ['d.trc'], options: opts }, false, true, undefined, undefined, false, 'dump')
    await settle()
    expect(only.traceLink(k).has({ sqlId: 'aaa' })).toBe(false)
  })
})

describe('an archive', () => {
  it('has its identity before the document is taken in: the notes are kept by it', async () => {
    const ws = new Workspace()
    let ready = false
    const e = engine({ '/t/a.trc.gz': plainDoc('aaa') })
    // the engine knows the identity only once the archive is unpacked
    const fetch = async (path: string, init?: RequestInit) => {
      if (!ready && !init?.method && path.startsWith('/engine/sessions/')) return json({ id: 's-/t/a.trc.gz', state: 'opening', rev: 1, paths: ['/t/a.trc.gz'], identity: '', files: [] })
      return e.fetch(path, init)
    }
    const on: Record<string, (ev: unknown) => void> = {}
    ws.attach({ on: (type: string, f: (ev: unknown) => void) => { on[type] = f; return () => {} } } as never)
    ws.bind({ client: { base: '', fetch } as never, addr: 'a', token: 't' })
    const k = ws.open({ paths: ['/t/a.trc.gz'], options: opts })
    await settle()
    expect(ws.tab(k)).toMatchObject({ state: 'opening', identity: '' })
    kv.set('id-/t/a.trc.gz', { bookmarks: [], notes: [{ id: 'n1', text: 'kept', target: { kind: 'trace' }, created: 'x', updated: 'x' }] })
    ready = true
    on.session({ id: 's-/t/a.trc.gz', state: 'ready', rev: 1 })
    await settle()
    const t = ws.tab(k)!
    expect(t).toMatchObject({ state: 'ready', identity: 'id-/t/a.trc.gz' })
    expect(t.session!.store.getState().annotations).toHaveLength(1)
  })
})

describe('the note of a file left out of a set', () => {
  it('offers to open the 10053 file it names, from the requested paths or from a folder', async () => {
    const ws = new Workspace()
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/engine/files') return json({ files: [{ path: '/t/opt_two.trc', size: 1, modified: '' }, { path: '/t/a.trc', size: 1, modified: '' }], dirs: ['/t'] })
      return init?.method === 'POST' ? json({ session: { id: 's', state: 'opening', paths: [] }, job: { id: 'j' } }, 202) : json({ id: 's', state: 'opening', paths: [] })
    })
    ws.bind({ client: { base: '', fetch } as never, addr: 'a', token: 't' })
    const direct = ws.open({ paths: ['/t/a.trc', '/t/opt_two.trc'], options: opts })
    const note = 'opt_two.trc is a 10053 file; open it on its own'
    const act = ws.noteAction(direct, note)!
    expect(act.label).toBe('Open opt_two.trc')
    act.run()
    await settle()
    expect(ws.getSnapshot().tabs.map((t) => t.set.paths)).toEqual([['/t/a.trc', '/t/opt_two.trc'], ['/t/opt_two.trc']])
    expect(ws.noteAction(direct, '2 optimizer (10053) dumps in this file, lines 54-18358; not shown as 10053 yet')).toBeNull()
    // a folder: the file is found by listing it
    const dir = ws.open({ paths: ['/t'], options: opts })
    Object.assign(ws.tab(dir)!, { dirs: ['/t'], files: [{ path: '/t/a.trc', name: 'a.trc' }] })
    ws.noteAction(dir, note)!.run()
    await settle()
    expect(ws.getSnapshot().route).toMatchObject({ kind: 'tab' })
    expect(ws.getSnapshot().tabs).toHaveLength(3) // the existing tab of that file was shown instead of a new one (openOrShow)
  })

  it('opens the file of an archive: from x.trc.gz by its trace name, from a zip by the path in it', async () => {
    const ws = new Workspace()
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/engine/files') return json({ files: [{ path: '/t/case.zip', size: 1, modified: '' }], dirs: [] })
      return init?.method === 'POST' ? json({ session: { id: 's', state: 'opening', paths: [] }, job: { id: 'j' } }, 202) : json({ id: 's', state: 'opening', paths: [] })
    })
    ws.bind({ client: { base: '', fetch } as never, addr: 'a', token: 't' })
    const note = 'opt_two.trc is a 10053 file; open it on its own'
    const gz = ws.open({ paths: ['/t/a.trc.gz', '/t/opt_two.trc.gz'], options: opts })
    Object.assign(ws.tab(gz)!, { files: [{ path: '/t/a.trc.gz', name: 'a.trc' }] })
    ws.noteAction(gz, note)!.run()
    await settle()
    expect(ws.getSnapshot().tabs.at(-1)!.set.paths).toEqual(['/t/opt_two.trc.gz'])
    const zip = ws.open({ paths: ['/t/case.zip'], options: opts })
    Object.assign(ws.tab(zip)!, { dirs: ['/t/case.zip'], files: [{ path: '/t/case.zip/adr/a.trc', name: 'a.trc' }] })
    ws.noteAction(zip, note)!.run()
    await settle()
    expect(ws.getSnapshot().tabs.at(-1)!.set.paths).toEqual(['/t/case.zip/opt_two.trc'])
  })

  it('offers nothing on a comparison tab or when the named file is already open in this tab', () => {
    const ws = new Workspace()
    const k = ws.open({ paths: ['/t/opt_two.trc'], options: opts })
    Object.assign(ws.tab(k)!, { files: [{ path: '/t/opt_two.trc', name: 'opt_two.trc' }] })
    expect(ws.noteAction(k, 'opt_two.trc is a 10053 file; open it on its own')).toBeNull()
    expect(ws.noteAction('gone', 'x is a 10053 file')).toBeNull()
  })
})

// keeps the unused import honest for tools that complain
void createSession
void ({} as Tab)

describe('a 10053 file opened with follow', () => {
  it('is opened again without follow when the engine refuses to follow it, once', async () => {
    const ws = new Workspace()
    const e = engine({ 'o.trc': optDoc }, { refuseFollow: true })
    ws.bind({ client: { base: '', fetch: e.fetch } as never, addr: 'a', token: 't' })
    const k = ws.open({ paths: ['o.trc'], options: { binds: 'keep', follow: true } })
    await settle()
    expect(e.posts).toEqual([{ paths: ['o.trc'], follow: true }, { paths: ['o.trc'], follow: undefined }])
    const t = ws.tab(k)!
    expect(t).toMatchObject({ state: 'ready', kind: '10053', live: false, error: null })
    expect(t.set.options.follow).toBeUndefined()
    expect(ws.getSnapshot().tabs).toHaveLength(1)
  })

  it('still fails for any other refusal', async () => {
    const ws = new Workspace()
    const e = engine({ 'p.trc': plainDoc() })
    const fetch = vi.fn(async (path: string, init?: RequestInit) => (init?.method === 'POST' ? json({ error: { code: 'bad_request', message: 'follow: p.trc is not a file' } }, 400) : e.fetch(path, init)))
    ws.bind({ client: { base: '', fetch } as never, addr: 'a', token: 't' })
    const k = ws.open({ paths: ['p.trc'], options: { binds: 'keep', follow: true } })
    await settle()
    expect(ws.tab(k)).toMatchObject({ state: 'failed', live: true })
    expect(ws.tab(k)!.error).toMatch(/not a file/)
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

describe('the title of a tab', () => {
  it('counts the files the session holds: a 10053 file left out of a 10046 set, the others of a set of 10053 files', async () => {
    const ws = new Workspace()
    const e = engine({ 'a.trc': plainDoc('q1'), 'o.trc': optDoc }, { held: (paths) => (paths[0] === 'a.trc' ? ['a.trc'] : ['o.trc']) })
    ws.bind({ client: { base: '', fetch: e.fetch } as never, addr: 'a', token: 't' })
    const mixed = ws.open({ paths: ['a.trc', 'o.trc'], options: opts })
    expect(ws.tab(mixed)!.title).toBe('a.trc (+1)') // what was asked for, until the session says
    const allOpt = ws.open({ paths: ['o.trc', 'x.trc', 'y.trc'], options: opts })
    await settle()
    expect(ws.tab(mixed)!.title).toBe('a.trc')
    expect(ws.tab(allOpt)!.title).toBe('o.trc')
    await settle()
    expect((kv.get('open') as { title: string }[]).map((t) => t.title)).toEqual(['a.trc', 'o.trc'])
  })

  it('keeps the title of a set that is whole, and of a folder', async () => {
    const ws = new Workspace()
    const e = engine({ 'a.trc': plainDoc(), 'dir': plainDoc() }, { held: (paths) => (paths[0] === 'dir' ? ['dir/1.trc', 'dir/2.trc'] : ['a.trc', 'b.trc']) })
    ws.bind({ client: { base: '', fetch: e.fetch } as never, addr: 'a', token: 't' })
    const set = ws.open({ paths: ['a.trc', 'b.trc'], options: opts })
    const folder = ws.open({ paths: ['dir'], options: opts })
    await settle()
    expect(ws.tab(set)!.title).toBe('a.trc (+1)')
    expect(ws.tab(folder)!.title).toBe('dir')
  })
})
