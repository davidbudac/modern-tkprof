import { describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@lib/data/client'
import type { JobInfo } from '../engine'
import type { Connections } from './ConnectionsProvider'
import type { Entry } from './model'
import { MIXED_REASON, NO_FOLLOW_REASON, compressedKind, duplicateName, fetchAndOpen, fetchOpenLabel, isCompressed, openPlan } from './remoteActions'

const f = (name: string, dir = '/t') => ({ name, path: `${dir}/${name}` })

describe('compressed files', () => {
  it('are .gz and .zip by name, in either case', () => {
    for (const n of ['a.trc.gz', 'A.TRC.GZ', 'alert.log.gz', 'set.zip', 'SET.ZIP']) expect(isCompressed(n)).toBe(true)
    for (const n of ['a.trc', 'a.trc.gz.bak', 'gz', 'zip', 'a.trm', 'a.zipx']) expect(isCompressed(n)).toBe(false)
  })
  it('have a tag: gzip or zip', () => {
    expect(compressedKind('a.trc.gz')).toBe('gzip')
    expect(compressedKind('b.ZIP')).toBe('zip')
    expect(compressedKind('a.trc')).toBe('')
  })
})

describe('what Open does with a selection', () => {
  it('reads plain trace files from the host', () => {
    expect(openPlan([f('a.trc'), f('b.trc')], 'lab')).toEqual({ kind: 'plain', blocked: '', hint: '', noFollow: '' })
  })
  it('copies compressed ones and opens the copy, and says where the copy is kept', () => {
    const p = openPlan([f('a.trc.gz')], 'lab')
    expect(p.kind).toBe('compressed')
    expect(p.blocked).toBe('')
    expect(p.hint).toContain('remote/lab/')
    expect(p.hint).toContain('does not follow the host')
    expect(p.noFollow).toBe(NO_FOLLOW_REASON)
    expect(openPlan([f('a.zip'), f('b.trc.gz')], 'lab').kind).toBe('compressed')
  })
  it('does not open compressed and plain files together, and says why', () => {
    const p = openPlan([f('a.trc'), f('b.trc.gz')], 'lab')
    expect(p).toMatchObject({ kind: 'mixed', blocked: MIXED_REASON, noFollow: NO_FOLLOW_REASON })
    expect(p.blocked).toContain('separately')
  })
  it('has nothing to say about an empty selection', () => {
    expect(openPlan([], 'lab')).toEqual({ kind: 'none', blocked: '', hint: '', noFollow: '' })
  })
  it('names the button', () => {
    expect(fetchOpenLabel(1)).toBe('Fetch and open the copy')
    expect(fetchOpenLabel(3)).toBe('Fetch and open 3 copies as one trace set')
  })
})

describe('two files of one name', () => {
  it('are found by name when their paths differ', () => {
    expect(duplicateName([f('a.trc.gz', '/x'), f('b.trc.gz', '/x')])).toBeNull()
    expect(duplicateName([f('a.trc.gz', '/x'), f('b.trc.gz', '/y'), f('a.trc.gz', '/y')])).toBe('a.trc.gz')
    expect(duplicateName([f('a.trc.gz', '/x'), f('a.trc.gz', '/x')])).toBeNull()
  })
})

describe('fetchAndOpen', () => {
  const conn = { id: 'lab', name: 'Lab' } as Entry
  const job = (over: Partial<JobInfo> = {}): JobInfo => ({ id: 'j1', kind: 'fetch', state: 'running', phase: 'fetch', done: 0, total: 10, unit: 'bytes', message: '', connection: 'lab', ...over })
  function cx(answer: () => Promise<unknown>) {
    const calls: { path: string; method?: string; body?: unknown }[] = []
    const client = {
      fetch: async (path: string, init?: RequestInit) => {
        calls.push({ path, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined })
        return answer() as Promise<Response>
      },
    } as unknown as ApiClient
    const c = {
      run: vi.fn((_id: string, fn: (cl: ApiClient) => Promise<unknown>) => fn(client)),
      trackJob: vi.fn(),
      notify: vi.fn(),
    }
    return { c: c as unknown as Connections, run: c.run, trackJob: c.trackJob, notify: c.notify, calls }
  }
  const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))

  it('starts a fetch without gzip in transit and tracks it to be opened when done', async () => {
    const t = cx(() => json(202, { job: job(), localPaths: ['/cache/remote/lab/a.trc.gz'] }))
    const opts = { binds: 'none' as const }
    expect(await fetchAndOpen(t.c, conn, [f('a.trc.gz')], opts)).toBe(true)
    expect(t.calls).toEqual([{ path: '/engine/connections/lab/fetch', method: 'POST', body: { paths: ['/t/a.trc.gz'], gzip: false } }])
    expect(t.trackJob).toHaveBeenCalledTimes(1)
    const [tracked, label, autoOpen, openOptions] = t.trackJob.mock.calls[0]
    expect(tracked.id).toBe('j1')
    expect(label).toBe('fetch a.trc.gz from Lab, then open')
    expect(autoOpen).toBe(true)
    expect(openOptions).toBe(opts)
    expect(t.notify).not.toHaveBeenCalled()
  })
  it('hands the copies of a job that is already done to be opened', async () => {
    const t = cx(() => json(202, { job: job({ state: 'done' }), localPaths: ['/c/a.zip', '/c/b.zip'] }))
    await fetchAndOpen(t.c, conn, [f('a.zip'), f('b.zip')])
    expect(t.trackJob.mock.calls[0][0].localPaths).toEqual(['/c/a.zip', '/c/b.zip'])
    expect(t.trackJob.mock.calls[0][1]).toBe('fetch 2 files from Lab, then open')
  })
  it('says a failure to start once and tracks nothing', async () => {
    const t = cx(() => json(502, { error: { code: 'remote', message: 'ssh: connect to host lab port 22: Connection refused' } }))
    expect(await fetchAndOpen(t.c, conn, [f('a.trc.gz')])).toBe(false)
    expect(t.trackJob).not.toHaveBeenCalled()
    expect(t.notify).toHaveBeenCalledTimes(1)
    expect(t.notify.mock.calls[0][0]).toContain('Fetch failed: ssh: connect to host lab port 22: Connection refused')
    expect(t.notify.mock.calls[0][1]).toBe('error')
  })
  it('refuses two files of one name before it asks the engine anything', async () => {
    const t = cx(() => json(202, { job: job(), localPaths: [] }))
    expect(await fetchAndOpen(t.c, conn, [f('a.trc.gz', '/x'), f('a.trc.gz', '/y')])).toBe(false)
    expect(t.calls).toEqual([])
    expect(t.run).not.toHaveBeenCalled()
    expect(t.notify.mock.calls[0][0]).toContain('two of the files are named a.trc.gz')
  })
})
