import { describe, expect, it } from 'vitest'
import { EngineError, type RemoteEntry } from './api'
import { PEEK_TICKED, PeekQueue, peekable, stampOf, stopText, wantedPaths, type PeekCall } from './remotePeek'
import { PARTIAL_GZ_TITLE, PARTIAL_TITLE, noTrace, partialTitle, peekSessions, type Peek } from '../workspace/folderPick'

const file = (name: string, size = 100, extra: Partial<RemoteEntry> = {}): RemoteEntry => ({
  name,
  path: `/t/${name}`,
  size,
  mode: '-rw-r-----',
  modTime: '2026-12-21T10:00:00Z',
  dir: false,
  link: false,
  ...extra,
})
const peek = (e: RemoteEntry, p: Partial<Peek> = {}): Peek => ({ path: e.path, size: e.size, modified: e.modTime, elapsedUs: 0, sqlTrace: true, sessions: [], sessionCount: 0, ...p })

/** A call that waits until the test lets it answer (or aborts it). */
function fake() {
  const calls: { paths: string[]; signal: AbortSignal; done: (r: Peek[] | Error) => void }[] = []
  const call: PeekCall = (paths, signal) =>
    new Promise<Peek[]>((resolve, reject) => {
      const done = (r: Peek[] | Error) => (r instanceof Error ? reject(r) : resolve(r))
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      calls.push({ paths, signal, done })
    })
  return { calls, call }
}
const tick = () => new Promise((r) => setTimeout(r, 0))

describe('which files are read', () => {
  it('reads trace files, not directories, links or other files', () => {
    expect(peekable(file('a.trc'))).toBe(true)
    expect(peekable(file('A.TRC'))).toBe(true)
    expect(peekable(file('a.trc.gz'))).toBe(true) // read from its first bytes
    expect(peekable(file('A.TRC.GZ'))).toBe(true)
    expect(peekable(file('set.zip'))).toBe(false) // a compressed file that is not a gzipped trace is not asked for
    expect(peekable(file('alert.log.gz'))).toBe(false)
    expect(peekable(file('a.trc.gz.bak'))).toBe(false)
    expect(peekable(file('a.trm'))).toBe(false)
    expect(peekable(file('alert.log'))).toBe(false)
    expect(peekable(file('b.trc', 1, { link: true }))).toBe(false)
    expect(peekable(file('c.trc', 1, { dir: true }))).toBe(false)
  })

  it('wants the rows in view in their order, then ticked ones out of view, a few', () => {
    const shown = Array.from({ length: 200 }, (_, i) => file(`f${String(i).padStart(3, '0')}.trc`))
    shown.splice(3, 0, file('x.log'))
    const view = new Set([shown[5].path, shown[4].path, shown[3].path])
    const ticked = new Set(shown.slice(100, 200).map((e) => e.path).concat(shown[4].path))
    const w = wantedPaths(shown, view, ticked).map((e) => e.path)
    expect(w.slice(0, 2)).toEqual([shown[4].path, shown[5].path]) // x.log is not a trace file; in view first, in the order shown
    expect(w.length).toBe(2 + PEEK_TICKED)
    expect(w[2]).toBe(shown[100].path)
    expect(wantedPaths(shown, new Set(), new Set()).length).toBe(0)
  })
})

describe('the peek queue', () => {
  it('asks for the wanted rows in small batches, a few requests at a time, and fills the rows as they come in', async () => {
    const f = fake()
    let changes = 0
    const q = new PeekQueue(f.call, () => changes++, { batch: 2, parallel: 2 })
    const es = ['a', 'b', 'c', 'd', 'e'].map((n) => file(`${n}.trc`))
    q.want(es)
    expect(f.calls.map((c) => c.paths)).toEqual([['/t/a.trc', '/t/b.trc'], ['/t/c.trc', '/t/d.trc']])
    expect(q.reading('/t/e.trc')).toBe(true)
    expect(q.peekOf(es[0])).toBeNull()
    f.calls[0].done([peek(es[0]), peek(es[1])])
    await tick()
    expect(q.peekOf(es[0])?.path).toBe('/t/a.trc')
    expect(f.calls.length).toBe(3)
    expect(f.calls[2].paths).toEqual(['/t/e.trc'])
    expect(q.requests).toBe(3)
    // asking again for what is in flight or read sends nothing
    q.want(es)
    expect(f.calls.length).toBe(3)
    f.calls[1].done([peek(es[2]), peek(es[3])])
    f.calls[2].done([peek(es[4])])
    await tick()
    expect(es.every((e) => q.peekOf(e))).toBe(true)
    expect(q.reading('/t/a.trc')).toBe(true) // still wanted: the row shows its summary, not a placeholder (the table checks the summary first)
    expect(changes).toBeGreaterThan(2)
  })

  it('keeps what it read for a file as listed, and reads again a file whose size or time changed', async () => {
    const f = fake()
    const q = new PeekQueue(f.call, () => {})
    const a = file('a.trc', 100)
    q.want([a])
    f.calls[0].done([peek(a)])
    await tick()
    expect(q.peekOf(a)).not.toBeNull()
    const grown = { ...a, size: 250 }
    expect(stampOf(grown)).not.toBe(stampOf(a))
    expect(q.peekOf(grown)).toBeNull()
    q.want([grown])
    expect(f.calls.length).toBe(2)
    // and the old answer is kept for the old listing until the new one arrives
    expect(q.peekOf(a)).not.toBeNull()
  })

  it('aborts a request when none of its rows is wanted any more, and keeps one that still is', () => {
    const f = fake()
    const q = new PeekQueue(f.call, () => {}, { batch: 2, parallel: 3 })
    const es = ['a', 'b', 'c', 'd'].map((n) => file(`${n}.trc`))
    q.want(es)
    expect(f.calls.length).toBe(2)
    q.want([es[1], es[2], es[3]]) // a filter: the first request still has b, the second c and d
    expect(f.calls[0].signal.aborted).toBe(false)
    q.want([es[2]]) // another screen: the first request has nothing wanted
    expect(f.calls[0].signal.aborted).toBe(true)
    expect(f.calls[1].signal.aborted).toBe(false)
    q.want([]) // another directory
    expect(f.calls[1].signal.aborted).toBe(true)
    expect(q.reading('/t/c.trc')).toBe(false)
  })

  it('stops at the first failure of the connection with one message, aborts the other requests and reads again on retry', async () => {
    const f = fake()
    let changes = 0
    const q = new PeekQueue(f.call, () => changes++, { batch: 1, parallel: 3 })
    const es = ['a', 'b', 'c', 'd', 'e'].map((n) => file(`${n}.trc`))
    q.want(es)
    expect(f.calls.length).toBe(3)
    f.calls[1].done(new EngineError(502, 'remote', 'ssh: connect to host h port 22: Connection refused'))
    await tick()
    expect(q.stopped).toBe('ssh: connect to host h port 22: Connection refused')
    expect(f.calls[0].signal.aborted && f.calls[2].signal.aborted).toBe(true)
    expect(f.calls.length).toBe(3) // nothing more is asked for
    expect(q.reading('/t/d.trc')).toBe(false) // no row says "reading…" any more
    q.want(es) // scrolling does not start it again
    expect(f.calls.length).toBe(3)
    q.retry()
    expect(q.stopped).toBeNull()
    expect(f.calls.length).toBe(6)
    expect(changes).toBeGreaterThan(0)
  })

  it('says a cancelled login as that, and stops', async () => {
    const f = fake()
    const q = new PeekQueue(f.call, () => {})
    q.want([file('a.trc')])
    f.calls[0].done(new EngineError(409, 'cancelled', 'cancelled'))
    await tick()
    expect(q.stopped).toBe('the login was cancelled')
    expect(stopText(new EngineError(502, 'remote', 'login refused'))).toBe('login refused')
  })

  it('does not stop for a file that could not be read: that is the row\'s own error', async () => {
    const f = fake()
    const q = new PeekQueue(f.call, () => {})
    const a = file('a.trc')
    q.want([a, file('b.trc')])
    f.calls[0].done([peek(a, { error: 'cannot read the file' }), peek(file('b.trc'))])
    await tick()
    expect(q.stopped).toBeNull()
    expect(q.peekOf(a)?.error).toBe('cannot read the file')
  })

  it('is quiet after dispose: requests are aborted and answers that come late are ignored', async () => {
    const f = fake()
    let changes = 0
    const q = new PeekQueue(f.call, () => changes++)
    const a = file('a.trc')
    q.want([a])
    const before = changes
    q.dispose()
    expect(f.calls[0].signal.aborted).toBe(true)
    f.calls[0].done([peek(a)])
    await tick()
    expect(q.peekOf(a)).toBeNull()
    q.want([a])
    expect(f.calls.length).toBe(1)
    expect(changes).toBe(before)
  })
})

describe('a partial summary', () => {
  const base = { sqlTrace: false, sessions: [{ id: '51.1', module: 'SQL*Plus' }], sessionCount: 1, elapsedUs: 0 }
  it('is never "no SQL trace": an absent kind is not seen there', () => {
    const p = peek(file('a.trc'), { sqlTrace: false })
    expect(noTrace(p)).toBe(true)
    expect(noTrace({ ...p, partial: true })).toBe(false)
  })

  it('counts its sessions as at least', () => {
    const one = peek(file('a.trc'), base)
    const two = peek(file('a.trc'), { ...base, sessions: [{ id: '51.1' }, { id: '52.2' }], sessionCount: 2 })
    expect(peekSessions(one)).toBe('51.1 SQL*Plus')
    expect(peekSessions({ ...one, partial: true })).toBe('51.1 SQL*Plus …')
    expect(peekSessions({ ...two, partial: true })).toBe('≥2 sessions: 51.1, 52.2')
    expect(peekSessions({ ...one, sessions: [], sessionCount: 0, partial: true })).toBe('–')
  })
})

describe('the peek of a gzipped trace', () => {
  it('has the start only: partial, with its own words for what that leaves open', () => {
    const e = file('a.trc.gz')
    const p = peek(e, { partial: true, compressed: true, kind: '10046', sessions: [{ id: '51.1' }], sessionCount: 1 })
    expect(noTrace(p)).toBe(false)
    expect(partialTitle(p)).toBe(PARTIAL_GZ_TITLE)
    expect(partialTitle({ ...p, compressed: undefined })).toBe(PARTIAL_TITLE)
    expect(PARTIAL_GZ_TITLE).toContain('compressed')
    expect(peekSessions(p)).toBe('51.1 …')
  })
})
