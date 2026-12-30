import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { TraceDoc } from './doc'
import { enqueueOf, freshAnswer, isEnqueue, lockIdNames, lockLabel, lockModeName, lockResources, lockWaitsOf, offsetTicks, queueLayout, staircase, LOCK_WAIT_ROWS, MAX_STAIR_TICKS, MIN_BAR_W, type LockWait, type LockWaits } from './lockqueue'
import type { ApiClient } from './client'
import { LocalSource, RemoteSource } from './source'
import { makeDoc, type WaitSpec } from './testdoc'
import type { Event, FileEntry, RawDocument } from './types'
import lockCase from './testdata/lockwaits-case.json'

const load = async (name: string) => {
  const raw = JSON.parse(gunzipSync(readFileSync(fileURLToPath(new URL(`./testdata/findings-${name}.json.gz`, import.meta.url)))).toString('utf8'))
  return TraceDoc.fromRaw(raw.doc as RawDocument)
}
const all = { window: null, files: null, contexts: null, events: null, includeIdle: true }
const ev = (id: number, name: string, p1Name: string, p2Name = '', p3Name = '', cls = 'Application', idle = false): Event => ({ id, name, class: cls, p1Name, p2Name, p3Name, idle })
const TX6 = 1415053318, TX4 = 1415053316, TM3 = 1414332419

// Same file as TestLockWaitsSharedCase and TestEnqueueOf in internal/analyze/lockwaits_test.go: the two implementations must give the same answers.
describe('the shared case', () => {
  it.each(lockCase.decode.map((d) => [d.p1, d] as const))('enqueueOf(%d) is the engine\'s decode', (_, d) => {
    expect(enqueueOf(d.p1)).toEqual({ type: d.type, mode: d.mode })
  })

  const w = lockCase.waits
  const waits: WaitSpec[] = Array.from({ length: w.n }, (_, i) => ({
    ctx: w.ctx[i], stmt: w.stmt[i], event: w.event[i], ela: w.ela[i], tim: w.tim[i], line: w.line[i], call: w.call[i],
    p1: w.p1[i], p2: w.p2[i], p3: w.p3[i], obj: w.obj[i], dep: w.dep[i], flags: w.flags[i],
  }))
  it.each(lockCase.cases.map((c, k) => [k, c] as const))('lockWaitsOf, case %d, gives the engine\'s answer', async (_, c) => {
    const doc = await makeDoc([], { waits, events: lockCase.events as Event[] })
    const q = c as { limit: number; from?: number; to?: number; contexts?: number[] }
    const window = q.from || q.to ? { startTim: q.from || -Infinity, endTim: q.to || Infinity } : null
    expect(lockWaitsOf(doc, { window, contexts: q.contexts ? new Set(q.contexts) : null, events: null, includeIdle: true }, q.limit)).toEqual(c.expect)
  })
})

describe('the enqueue decoder', () => {
  it('reads a p1 above 2^31 by division, where a signed shift would not', () => {
    const p1 = 0xd4580006 // 3,562,536,966
    expect(p1).toBeGreaterThan(2 ** 31)
    expect(p1 >> 24).toBeLessThan(0) // what the decoder must not do
    expect(enqueueOf(p1)).toEqual({ type: '0xd458', mode: 6 })
    expect(enqueueOf(2 ** 32 + TX6)).toEqual({ type: 'TX', mode: 6 }) // only the low 32 bits count
  })

  it('reads TM and a TX in mode 4', () => {
    expect(enqueueOf(TM3)).toEqual({ type: 'TM', mode: 3 })
    expect(enqueueOf(TX4)).toEqual({ type: 'TX', mode: 4 })
    expect([1, 2, 3, 4, 5, 6, 7].map(lockModeName)).toEqual(['null', 'row share', 'row exclusive', 'share', 'share row exclusive', 'exclusive', 'mode 7'])
  })

  it('classifies by the parameter name, not the event name', () => {
    expect(isEnqueue(ev(0, 'enq: TX - row lock contention', 'name|mode', 'usn<<16 | slot', 'sequence'))).toBe(true)
    expect(isEnqueue(ev(1, 'enqueue', 'name|mode', 'id1', 'id2'))).toBe(true)
    expect(isEnqueue(ev(2, 'latch: enqueue hash chains', 'address', 'number', 'why'))).toBe(false)
    expect(isEnqueue(ev(3, 'enq: of a release without names', ''))).toBe(false)
    expect(isEnqueue(undefined)).toBe(false)
  })

  it('labels a resource by its type', () => {
    expect(lockLabel('TX', 9 * 65536 + 1, 26468)).toBe('TX 9.1.26468')
    expect(lockLabel('TM', 184928, 0, (o) => `MTK.MTK_HOT#${o}`)).toBe('TM MTK.MTK_HOT#184928')
    expect(lockLabel('TM', 184928, 3)).toBe('TM obj# 184928 part 3')
    expect(lockLabel('KO', 65604, 1)).toBe('KO 65604.1')
    expect(lockIdNames('TX', undefined)).toEqual(['usn<<16 | slot', 'sequence'])
    expect(lockIdNames('KO', ev(0, 'enq: KO - fast object checkpoint', 'name|mode', '2', '0'))).toEqual(['2', '0'])
    expect(lockIdNames('ZZ', undefined)).toEqual(['p2', 'p3'])
  })
})

// docs/PLAN-VIEWS-2.md § 2 "Queue": testdata/sets/lock_episodes_big
describe('the lock queues of lock_episodes_big', () => {
  const answer = async () => { const doc = await load('lock_episodes_big'); return { doc, w: lockWaitsOf(doc, all, LOCK_WAIT_ROWS) } }

  it('has 123 enqueue waits of 36,443,068 µs, all TX mode 6 with one p1', async () => {
    const { doc, w } = await answer()
    expect(w).toMatchObject({ total: 123, us: 36443068, partial: false })
    expect(w.rows).toHaveLength(123)
    expect(new Set(w.rows.map((r) => `${r.type} ${r.mode} ${doc.events[r.event].name}`))).toEqual(new Set(['TX 6 enq: TX - row lock contention']))
    expect(new Set(Array.from({ length: doc.waits.n }, (_, i) => i).filter((i) => isEnqueue(doc.events[doc.waits.event[i]])).map((i) => doc.waits.p1[i]))).toEqual(new Set([TX6]))
    expect(w.rows.every((r, i) => i === 0 || r.tim - r.ela >= w.rows[i - 1].tim - w.rows[i - 1].ela)).toBe(true)
    // the source answers the same
    expect(new LocalSource(doc).lockWaits(all, LOCK_WAIT_ROWS)).toEqual(w)
  })

  it('has 42 resources, 18 of them queues, with the waiters of the plan', async () => {
    const { doc, w } = await answer()
    const { resources, clock, otherClocks, sessions } = lockResources(w, doc)
    expect([clock, otherClocks]).toEqual([0, 0])
    // one clock: the 11 files' wall clock − tim lie within 460 µs of each other at their first stamp, within 698 µs over their
    // first and last (PLAN-VIEWS-2 § 2 writes 703 µs; the document keeps these two stamps per file)
    const files = doc.file.files!
    expect(files).toHaveLength(11)
    expect(files.every((f) => (f.clock ?? 0) === 0 && f.firstWallUs > 0 && f.firstTim > 0 && f.lastWallUs > 0 && f.lastTim > 0)).toBe(true)
    const spread = (x: number[]) => Math.max(...x) - Math.min(...x)
    const first = files.map((f) => f.firstWallUs - f.firstTim), last = files.map((f) => f.lastWallUs - f.lastTim)
    expect([spread(first), spread([...first, ...last])]).toEqual([460, 698])
    expect(sessions).toBe(10) // w1 to w10; the eleventh session of the set never waits
    expect(resources).toHaveLength(42)
    expect(resources.filter((r) => r.sessions >= 2)).toHaveLength(18)
    expect(resources.filter((r) => r.queue)).toHaveLength(18) // every one of them overlaps
    const per: Record<number, number> = {}
    for (const r of resources) per[r.sessions] = (per[r.sessions] ?? 0) + 1
    expect(per).toEqual({ 1: 24, 2: 3, 3: 4, 5: 2, 6: 2, 7: 1, 8: 3, 9: 2, 10: 1 })
    expect(resources.reduce((s, r) => s + r.us, 0)).toBe(36443068)
    expect(resources.reduce((s, r) => s + r.waits.length, 0)).toBe(123)
    // sorted by total wait: the most expensive first
    expect(resources.slice(0, 3).map((r) => [r.label, r.sessions, r.us])).toEqual([['TX 5.32.25930', 9, 7525564], ['TX 10.26.21562', 8, 5339208], ['TX 4.7.22193', 9, 4745848]])
    const by = (label: string) => resources.find((r) => r.label === label)!
    // the deepest
    const deepest = [...resources].sort((a, b) => b.sessions - a.sessions || b.us - a.us)[0]
    expect(deepest).toMatchObject({ label: 'TX 9.1.26468', sessions: 10, depth: 10, us: 3305916, from: 79246880437, to: 79247331796, inOrder: true, modes: [6] })
    expect(deepest.waits).toHaveLength(10)
    expect(by('TX 5.32.25930')).toMatchObject({ sessions: 9, us: 7525564, from: 79229360359, to: 79230524825, longest: 1163376, inOrder: true })
    expect(by('TX 4.7.22193')).toMatchObject({ sessions: 9, us: 4745848, drainUs: 1286, inOrder: true })
    // the longest single wait, and the largest drain over the 18 queues
    expect(Math.max(...resources.map((r) => r.longest))).toBe(1163376)
    const drains = resources.filter((r) => r.queue).map((r) => r.drainUs)
    expect(drains).toHaveLength(18)
    expect(Math.max(...drains)).toBe(1286)
    expect(Math.min(...drains)).toBeGreaterThan(0)
    // a resource with one waiter has no drain and no order
    const single = resources.filter((r) => r.sessions === 1)
    expect(single.every((r) => r.drainUs === -1 && r.inOrder === null && r.depth === 1 && !r.queue)).toBe(true)
    // the object of the rows: MTK_HOT, from the wait lines' obj#
    expect(new Set(resources.map((r) => r.obj))).toEqual(new Set([184928]))
    // every TX here is one episode
    expect(resources.every((r) => r.groups.length === 1 && r.groups[0].n === r.waits.length)).toBe(true)
  })

  it('draws TX 9.1.26468 as ten bars whose ends lie within the bound', async () => {
    const { doc, w } = await answer()
    const r = lockResources(w, doc).resources.find((x) => x.label === 'TX 9.1.26468')!
    const st = staircase(r, r.groups[0], doc)
    expect(st.bars).toHaveLength(10)
    expect(st).toMatchObject({ n: 10, from: 79246880437, to: 79247331796, inOrder: true })
    const ends = st.bars.map((b) => b.wait.tim)
    expect(Math.max(...ends) - Math.min(...ends)).toBe(st.drainUs)
    expect(st.drainUs).toBeLessThanOrEqual(1286)
    expect(st.drainUs).toBe(1248)
    // by arrival, and released in that order: the gaps between releases are the plan's 63 to 317 µs
    expect(st.bars.every((b, i) => i === 0 || b.x0 >= st.bars[i - 1].x0)).toBe(true)
    expect(st.bars[0].gapUs).toBe(-1)
    const gaps = st.bars.slice(1).map((b) => b.gapUs)
    expect(gaps.reduce((s, g) => s + g, 0)).toBe(st.drainUs)
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(63)
    expect(Math.max(...gaps)).toBeLessThanOrEqual(317)
    // ten different sessions; every bar ends at the right edge of the queue's axis (within a pixel of 1,000) and is on the release axis
    expect(new Set(st.bars.map((b) => b.session)).size).toBe(10)
    expect(st.bars.every((b) => b.x1 > 0.997 && b.z1 !== null && b.z1 > 0 && b.z1 < 1)).toBe(true)
    // the other sessions' commits in range: the one session of the set that does not wait here, never one of the waiters
    expect(st.ticks.length).toBeGreaterThan(0)
    const waiting = new Set(st.bars.map((b) => b.session))
    expect(st.ticks.every((t) => !waiting.has(t.session) && !t.rollback && t.line > 0)).toBe(true)
    expect(new Set(st.ticks.map((t) => t.session)).size).toBe(1)
    // one of them lies just before the first release: on the release axis
    const first = Math.min(...ends)
    const before = st.ticks.filter((t) => t.z !== null && t.tim <= first)
    expect(before).toHaveLength(1)
    expect(first - before[0].tim).toBe(80)
  })

  it('narrows with the scope: a window, a selection of sessions, the event filter', async () => {
    const { doc, w } = await answer()
    const r = lockResources(w, doc).resources.find((x) => x.label === 'TX 5.32.25930')!
    const inWin = lockWaitsOf(doc, { ...all, window: { startTim: r.from, endTim: r.to } }, LOCK_WAIT_ROWS)
    expect(lockResources(inWin, doc).resources.find((x) => x.key === r.key)).toMatchObject({ sessions: 9, us: 7525564 })
    const ctxs = new Set([r.waits[0].ctx])
    const one = lockWaitsOf(doc, { ...all, contexts: ctxs }, LOCK_WAIT_ROWS)
    expect(one.total).toBeGreaterThan(0)
    expect(one.rows.every((x) => x.ctx === r.waits[0].ctx)).toBe(true)
    expect(lockResources(one, doc).resources.every((x) => x.sessions === 1 && !x.queue)).toBe(true)
    // the filter on think time keeps no call and so no enqueue wait: they are all inside calls
    const idle = doc.events.findIndex((e) => e.name === 'SQL*Net message from client')
    expect(lockWaitsOf(doc, { ...all, events: new Set([idle]) }, LOCK_WAIT_ROWS)).toEqual({ total: 0, us: 0, partial: false, rows: [] })
    // the filter on the row lock event keeps them all
    expect(lockWaitsOf(doc, { ...all, events: new Set([w.rows[0].event]) }, LOCK_WAIT_ROWS).total).toBe(123)
  })

  it('holds no more than the limit: the probe for one wait gets the longest, the earlier of equal ones', async () => {
    const { doc, w } = await answer()
    const longest = [...w.rows].sort((a, b) => b.ela - a.ela)[0]
    expect(lockWaitsOf(doc, all, 1)).toEqual({ total: 123, us: 36443068, partial: true, rows: [longest] })
    // every limit gives what sorting them all gave: by wait, of equal ones the earlier in the trace; rows by start
    const id = new Map(w.rows.map((r) => [r, doc.waits.line.indexOf(r.line)]))
    for (const limit of [2, 7, 50, 122, 123, 124]) {
      const want = [...w.rows].sort((a, b) => b.ela - a.ela || id.get(a)! - id.get(b)!).slice(0, limit).sort((a, b) => a.tim - a.ela - (b.tim - b.ela) || id.get(a)! - id.get(b)!)
      expect(lockWaitsOf(doc, all, limit)).toEqual({ total: 123, us: 36443068, partial: limit < 123, rows: want })
    }
    const events = [ev(0, 'enq: TX - row lock contention', 'name|mode')]
    const tie = await makeDoc([], { events, waits: [10, 20, 30, 40].map((line) => ({ ctx: 0, stmt: 0, event: 0, p1: TX6, p2: 1, p3: 1, ela: 5, tim: 100 + line, line })) })
    expect(lockWaitsOf(tie, all, 2).rows.map((r) => r.line)).toEqual([10, 20])
  })

  it('keeps the longest above the limit and says so', async () => {
    const { doc, w } = await answer()
    const p = lockWaitsOf(doc, all, 10)
    expect(p).toMatchObject({ total: 123, us: 36443068, partial: true })
    const tenth = w.rows.map((r) => r.ela).sort((a, b) => b - a)[9]
    expect(p.rows).toHaveLength(10)
    expect(p.rows.every((r) => r.ela >= tenth)).toBe(true)
    expect(p.rows.every((r, i) => i === 0 || r.tim - r.ela >= p.rows[i - 1].tim - p.rows[i - 1].ela)).toBe(true)
  })
})

describe('DataSource.lockWaits', () => {
  const fakeClient = (answer: (url: string) => Response) => {
    const fetch = vi.fn(async (url: string) => answer(url))
    return { client: { base: '', fetch } as unknown as ApiClient, fetch }
  }

  it('LocalSource has no answer without facts', async () => {
    const doc = await load('lock_episodes_big')
    Object.defineProperty(doc, 'hasFacts', { value: false })
    expect(new LocalSource(doc).lockWaits(all, LOCK_WAIT_ROWS)).toBeNull()
  })

  it('RemoteSource asks api/locks/waits with the limit and the scope; 404 is "not available", asked once', async () => {
    const doc = await load('lock_episodes_big')
    const body: LockWaits = { total: 1, us: 7, partial: false, rows: [{ line: 3, ctx: 0, stmt: 1, call: 2, tim: 10, ela: 7, event: 0, type: 'TX', mode: 6, id1: 1, id2: 2, obj: -1 }] }
    const ok = fakeClient(() => new Response(JSON.stringify(body)))
    const r = await new RemoteSource(doc, ok.client).lockWaits({ window: { startTim: 5, endTim: 9 }, files: null, contexts: new Set([1, 0]), events: new Set([4]), includeIdle: false }, 20000.7)
    expect(r).toEqual(body)
    expect(ok.fetch.mock.calls[0][0]).toBe('/api/locks/waits?limit=20000&from=5&to=9&contexts=0%2C1&events=4&idle=0')
    const old = fakeClient(() => new Response('404 page not found', { status: 404 }))
    const src = new RemoteSource(doc, old.client)
    expect(await src.lockWaits(all, 1)).toBeNull()
    expect(await src.lockWaits({ ...all, contexts: new Set([1]) }, LOCK_WAIT_ROWS)).toBeNull()
    expect(old.fetch).toHaveBeenCalledTimes(1)
    const bad = fakeClient(() => new Response('boom', { status: 500 }))
    await expect(new RemoteSource(doc, bad.client).lockWaits(all, 1)).rejects.toThrow(/boom/)
  })
})

describe('a single session', () => {
  it('io_waits.trc: three waits on one KO resource, no queue', async () => {
    const doc = await load('io_waits')
    const w = lockWaitsOf(doc, all, LOCK_WAIT_ROWS)
    expect(w).toMatchObject({ total: 3, us: 631705 + 2323426 + 1793, partial: false })
    const { resources } = lockResources(w, doc)
    expect(lockResources(w, doc).sessions).toBe(1)
    expect(resources).toHaveLength(1)
    expect(resources[0]).toMatchObject({ label: 'KO 65604.1', type: 'KO', sessions: 1, depth: 1, queue: false, drainUs: -1, inOrder: null, longest: 2323426, modes: [6], obj: 108611 })
    expect(resources[0].groups.map((g) => g.n)).toEqual([1, 1, 1]) // three episodes, one wait each
    const st = staircase(resources[0], resources[0].groups[1], doc)
    expect(st).toMatchObject({ n: 1, drainUs: -1, inOrder: null, arrivalsUs: 0, ticks: [] })
    expect(st.bars.map((b) => [b.wait.line, b.x0, b.x1, b.gapUs])).toEqual([[263, 0, 1, -1]])
  })

  it('a trace without enqueue waits has none', async () => {
    const doc = await load('think_time')
    expect(lockWaitsOf(doc, all, LOCK_WAIT_ROWS)).toEqual({ total: 0, us: 0, partial: false, rows: [] })
    expect(lockResources({ rows: [] }, doc)).toEqual({ clock: 0, otherClocks: 0, sessions: 0, resources: [] })
  })
})

// hand-built: what no fixture has (TM, a TX in mode 4, repeated episodes, two clocks)
describe('lockResources', () => {
  const events = [
    ev(0, 'enq: TX - row lock contention', 'name|mode', 'usn<<16 | slot', 'sequence'),
    ev(1, 'enq: TM - contention', 'name|mode', 'object #', 'table/partition'),
    ev(2, 'enq: TX - allocate ITL entry', 'name|mode', 'usn<<16 | slot', 'sequence', 'Configuration'),
    ev(3, 'db file sequential read', 'file#', 'block#', 'blocks', 'User I/O'),
    ev(4, 'SQL*Net message from client', 'driver id', '#bytes', '', 'Idle', true),
  ]
  const file = (idx: number, clock: number): FileEntry => ({
    idx, path: `/t/f${idx}.trc`, name: `f${idx}.trc`, size: 1, lines: 1, firstTim: 1000, lastTim: 9000, firstWallUs: 0, lastWallUs: 0,
    processPid: String(100 + idx), instance: 'ORCL', traceFile: `f${idx}.trc`, px: false, chain: idx, followed: false, clock,
  } as FileEntry)
  const wait = (ctx: number, event: number, p1: number, p2: number, p3: number, start: number, end: number, extra: Partial<WaitSpec> = {}): WaitSpec =>
    ({ ctx, stmt: 0, event, p1, p2, p3, ela: end - start, tim: end, ...extra })
  const four = { files: [file(0, 0), file(1, 0), file(2, 0), file(3, 0)], contexts: [{ fileIdx: 0, sessionId: '10.1' }, { fileIdx: 1, sessionId: '11.1' }, { fileIdx: 2, sessionId: '12.1' }, { fileIdx: 3, sessionId: '13.1' }] }

  it('groups a TM lock by its object, in episodes, and tells the modes apart', async () => {
    const doc = await makeDoc([], {
      ...four, events,
      waits: [
        wait(0, 1, TM3, 77, 0, 1000, 2000), // episode 1: two sessions overlap, released out of arrival order
        wait(1, 1, TM3, 77, 0, 1200, 1900),
        wait(2, 3, 5, 100, 1, 1500, 1600), // not an enqueue wait
        wait(0, 1, TM3, 77, 0, 2000, 2400), // episode 2 starts where episode 1 ends: one wait
        wait(1, 2, TX4, 3 * 65536 + 4, 99, 3000, 3500), // a TX in share mode
        wait(2, 2, TX6, 3 * 65536 + 4, 99, 3100, 3600), // the same resource in exclusive mode
        wait(3, 1, TM3, 77, 0, 5000, 5300, { obj: 500 }), // episode 3: three sessions
        wait(0, 1, TM3, 77, 0, 5100, 5310),
        wait(1, 1, TM3, 77, 0, 5200, 5330),
        wait(2, 4, 0, 0, 0, 6000, 9000, { idle: true }),
      ],
    })
    const w = lockWaitsOf(doc, all, LOCK_WAIT_ROWS)
    expect(w.total).toBe(8)
    expect(w.rows.map((r) => `${r.type}${r.mode}`)).toEqual(['TM3', 'TM3', 'TM3', 'TX4', 'TX6', 'TM3', 'TM3', 'TM3'])
    const { resources } = lockResources(w, doc)
    expect(resources.map((r) => r.label)).toEqual(['TM obj# 77', 'TX 3.4.99'])
    const tm = resources[0]
    expect(tm).toMatchObject({ type: 'TM', id1: 77, id2: 0, obj: 77, sessions: 3, us: 1000 + 700 + 400 + 300 + 210 + 130, from: 1000, to: 5330, longest: 1000, depth: 3, queue: true, modes: [3] })
    expect(tm.groups.map((g) => [g.first, g.n, g.from, g.to, g.sessions, g.drainUs, g.inOrder])).toEqual([
      [0, 2, 1000, 2000, 2, 100, false], // the second to arrive left first
      [2, 1, 2000, 2400, 1, -1, null],
      [3, 3, 5000, 5330, 3, 30, true],
    ])
    // the row's drain and order are the final group's
    expect([tm.drainUs, tm.inOrder]).toEqual([30, true])
    const tx = resources[1]
    expect(tx).toMatchObject({ type: 'TX', sessions: 2, depth: 2, queue: true, modes: [4, 6], drainUs: 100, inOrder: true, obj: -1 })
  })

  it('counts two waits of one session after each other as no queue', async () => {
    const doc = await makeDoc([], { ...four, events, waits: [wait(0, 0, TX6, 65536, 1, 1000, 2000), wait(0, 0, TX6, 65536, 1, 2000, 2500), wait(1, 0, TX6, 65536, 1, 3000, 3100)] })
    const { resources } = lockResources(lockWaitsOf(doc, all, LOCK_WAIT_ROWS), doc)
    expect(resources).toHaveLength(1)
    expect(resources[0]).toMatchObject({ label: 'TX 1.0.1', sessions: 2, depth: 1, queue: false, drainUs: -1, inOrder: null })
    expect(resources[0].groups.map((g) => g.n)).toEqual([1, 1, 1])
  })

  it('counts sessions, not waits: two contexts of one process that overlap are no queue', async () => {
    // contexts 0 and 1 are one process (one file), 2 another
    const one = { files: [file(0, 0), file(1, 0)], contexts: [{ fileIdx: 0, sessionId: '10.1' }, { fileIdx: 0, sessionId: '10.2' }, { fileIdx: 1, sessionId: '11.1' }] }
    const alone = await makeDoc([], { ...one, events, waits: [wait(0, 0, TX6, 65536, 1, 1000, 2000), wait(1, 0, TX6, 65536, 1, 1500, 2600)] })
    const [r] = lockResources(lockWaitsOf(alone, all, LOCK_WAIT_ROWS), alone).resources
    expect(r).toMatchObject({ sessions: 1, depth: 1, queue: false, drainUs: -1, inOrder: null })
    expect(r.groups).toEqual([{ first: 0, n: 2, from: 1000, to: 2600, sessions: 1, us: 2100, drainUs: -1, inOrder: null }])
    expect(staircase(r, r.groups[0], alone)).toMatchObject({ n: 2, drainUs: -1, inOrder: null, release0: 2000 })
    // with another session waiting at the same time it is a queue of two sessions, three waits deep in lanes only
    const both = await makeDoc([], { ...one, events, waits: [wait(0, 0, TX6, 65536, 1, 1000, 2000), wait(1, 0, TX6, 65536, 1, 1500, 2600), wait(2, 0, TX6, 65536, 1, 1700, 2650)] })
    const [q] = lockResources(lockWaitsOf(both, all, LOCK_WAIT_ROWS), both).resources
    expect(q).toMatchObject({ sessions: 2, depth: 2, queue: true, drainUs: 650, inOrder: true })
    expect(queueLayout([q], { from: 1000, to: 2650, width: 300, rowH: 24 })[0].lanes).toBe(3)
  })

  it('draws the clock with the most enqueue waits and counts the others', async () => {
    const two = { files: [file(0, 0), file(1, 1), file(2, 1)], contexts: [{ fileIdx: 0 }, { fileIdx: 1 }, { fileIdx: 2 }] }
    const doc = await makeDoc([], {
      ...two, events,
      waits: [
        wait(0, 0, TX6, 65536, 1, 1000, 2000), // clock 0: one wait
        wait(1, 0, TX6, 65536, 1, 900000, 900500), // clock 1: the same ids on another boot are another transaction
        wait(2, 0, TX6, 65536, 1, 900100, 900510),
      ],
    })
    const w = lockWaitsOf(doc, all, LOCK_WAIT_ROWS)
    const lr = lockResources(w, doc)
    expect([lr.clock, lr.otherClocks]).toEqual([1, 1])
    expect(lr.resources).toHaveLength(1)
    expect(lr.resources[0]).toMatchObject({ sessions: 2, from: 900000, to: 900510, queue: true, drainUs: 10 })
    // a tie goes to the lower clock
    const tie: LockWaits = { total: 2, us: 0, partial: false, rows: [w.rows[0], w.rows[1]] }
    expect(lockResources(tie, doc)).toMatchObject({ clock: 0, otherClocks: 1 })
  })

  it('leaves idle enqueue waits out when the scope hides idle waits', async () => {
    const doc = await makeDoc([], { ...four, events, waits: [wait(0, 0, TX6, 65536, 1, 1000, 2000), wait(1, 0, TX6, 65536, 1, 1000, 2000, { idle: true })] })
    expect(lockWaitsOf(doc, all, LOCK_WAIT_ROWS).total).toBe(2)
    expect(lockWaitsOf(doc, { ...all, includeIdle: false }, LOCK_WAIT_ROWS).total).toBe(1)
  })
})

describe('staircase', () => {
  const events = [ev(0, 'enq: TX - row lock contention', 'name|mode', 'usn<<16 | slot', 'sequence')]
  const contexts = [{ fileIdx: 0, sessionId: '10.1' }, { fileIdx: 0, sessionId: '10.1' }, { fileIdx: 1, sessionId: '11.1' }, { fileIdx: 2, sessionId: '12.1' }]
  const wait = (ctx: number, start: number, end: number): WaitSpec => ({ ctx, stmt: 0, event: 0, p1: TX6, p2: 65536, p3: 1, ela: end - start, tim: end })

  it('puts the releases on their own axis and the other sessions\' commits and rollbacks beside them', async () => {
    const doc = await makeDoc([], {
      events, contexts,
      waits: [wait(0, 100000, 500000), wait(2, 200000, 500400)],
      transactions: [
        { tim: 499900, context: 3, line: 7 }, // another session, 100 µs before the first release
        { tim: 300000, context: 3, line: 5, rollback: 1 }, // another session, mid-queue: on the queue's axis only
        { tim: 500200, context: 1, line: 9 }, // the first waiter's own commit (its other context): not a candidate
        { tim: 900000, context: 3, line: 11 }, // after both axes
      ],
    })
    const r = lockResources(lockWaitsOf(doc, all, LOCK_WAIT_ROWS), doc).resources[0]
    const st = staircase(r, r.groups[0], doc)
    expect(st).toMatchObject({ from: 100000, to: 500400, zFrom: 500000 - 250, zTo: 500400 + 50, n: 2, arrivalsUs: 100000, drainUs: 400, inOrder: true, ticksTotal: 2 })
    expect(st.bars.map((b) => [b.x0, b.x1, b.gapUs])).toEqual([[0, 400000 / 400400, -1], [100000 / 400400, 1, 400]])
    // both waits started long before the release axis: their bars run from its left edge to their release
    expect(st.bars.map((b) => [b.z0, b.z1])).toEqual([[0, 250 / 700], [0, 650 / 700]])
    expect(st.ticks.map((t) => [t.line, t.rollback, t.x !== null, t.z, t.label])).toEqual([[5, true, true, null, false], [7, false, true, 150 / 700, true]])
  })

  it('says how far each candidate is from the first release', async () => {
    const doc = await makeDoc([], {
      events, contexts, waits: [wait(0, 100000, 500000), wait(2, 200000, 500400)],
      transactions: [{ tim: 499900, context: 3, line: 7 }, { tim: 500000, context: 3, line: 8 }, { tim: 500300, context: 3, line: 9, rollback: 1 }],
    })
    const r = lockResources(lockWaitsOf(doc, all, LOCK_WAIT_ROWS), doc).resources[0]
    const st = staircase(r, r.groups[0], doc)
    expect(st.release0).toBe(500000)
    expect(st.ticks.map((t) => [t.line, t.fromFirstUs, t.rollback])).toEqual([[7, -100, false], [8, 0, false], [9, 300, true]])
  })

  it('keeps the ticks nearest a release, and always the last one before the first release', async () => {
    // releases at 5000 and 6000; a commit at 4999; 200 commits at 5400 to 5599, nearer the middle of the releases than it is
    const crowd = Array.from({ length: 200 }, (_, i) => ({ tim: 5400 + i, context: 3, line: 100 + i }))
    const doc = await makeDoc([], { events, contexts, waits: [wait(0, 1000, 5000), wait(2, 2000, 6000)], transactions: [{ tim: 4999, context: 3, line: 7 }, ...crowd] })
    const r = lockResources(lockWaitsOf(doc, all, LOCK_WAIT_ROWS), doc).resources[0]
    const st = staircase(r, r.groups[0], doc)
    expect([st.ticksTotal, st.ticks.length]).toEqual([201, MAX_STAIR_TICKS])
    expect(st.ticks[0]).toMatchObject({ tim: 4999, line: 7, fromFirstUs: -1 })
    expect(st.ticks.some((t) => t.tim === 5500)).toBe(false) // the one farthest from both releases went
    // the last before the first release stays even when 200 others are nearer a release
    const late = Array.from({ length: 200 }, (_, i) => ({ tim: 6000 + i % 40, context: 3, line: 100 + i }))
    const far = await makeDoc([], { events, contexts, waits: [wait(0, 1000, 5000), wait(2, 2000, 6000)], transactions: [{ tim: 3000, context: 3, line: 5 }, { tim: 4700, context: 3, line: 7 }, ...late] })
    const fr = lockResources(lockWaitsOf(far, all, LOCK_WAIT_ROWS), far).resources[0]
    const ft = staircase(fr, fr.groups[0], far)
    expect([ft.ticksTotal, ft.ticks.length]).toEqual([202, MAX_STAIR_TICKS])
    expect(ft.ticks.filter((t) => t.tim < 5000).map((t) => t.line)).toEqual([7])
  })

  it('writes a session beside a tick of the release axis only where there is room', async () => {
    const doc = await makeDoc([], {
      events, contexts, waits: [wait(0, 100000, 500000), wait(2, 200000, 500400)],
      transactions: [{ tim: 499800, context: 3 }, { tim: 499850, context: 3 }, { tim: 500100, context: 3 }, { tim: 500390, context: 3 }],
    })
    const r = lockResources(lockWaitsOf(doc, all, LOCK_WAIT_ROWS), doc).resources[0]
    const st = staircase(r, r.groups[0], doc)
    expect(st.ticks.map((t) => [Math.round(t.z! * 700), t.label])).toEqual([[50, true], [100, false], [350, true], [640, true]])
  })

  it('draws at most `max` bars and still counts them all', async () => {
    const doc = await makeDoc([], { events, contexts, waits: [wait(0, 1000, 5000), wait(2, 2000, 5010), wait(3, 3000, 5020)] })
    const r = lockResources(lockWaitsOf(doc, all, LOCK_WAIT_ROWS), doc).resources[0]
    const st = staircase(r, r.groups[0], doc, 2)
    expect([st.bars.length, st.n, st.drainUs]).toEqual([2, 3, 20])
  })
})

describe('queueLayout', () => {
  const lw = (start: number, end: number, mode = 6): LockWait => ({ line: 1, ctx: 0, stmt: 0, call: -1, tim: end, ela: end - start, event: 0, type: 'TX', mode, id1: 1, id2: 1, obj: -1 })
  const axis = { from: 0, to: 1000, width: 500, rowH: 22 }

  it('stacks a queue by arrival into a staircase that ends together', () => {
    const [row] = queueLayout([{ key: 'a', waits: [lw(100, 900), lw(300, 902), lw(500, 904)] }], axis)
    expect(row.lanes).toBe(3)
    expect(row.bars.map((b) => [b.x, b.w, b.n])).toEqual([[50, 400, 1], [150, 301, 1], [250, 202, 1]])
    expect(row.bars.map((b) => b.y)).toEqual([3.5, 8.5, 13.5]) // three lanes of 5 px, centred in the 22 px row
    expect(row.bars.every((b) => b.y + b.h <= axis.rowH && b.h === 4)).toBe(true)
  })

  it('reuses a lane once its wait has ended, and keeps a short wait visible', () => {
    const [row] = queueLayout([{ key: 'a', waits: [lw(0, 1), lw(400, 401), lw(990, 1000)] }], axis)
    expect(row.lanes).toBe(1)
    expect(row.bars.map((b) => [b.x, b.w, b.y])).toEqual([[0, MIN_BAR_W, 8.5], [200, MIN_BAR_W, 8.5], [495, 5, 8.5]])
  })

  it('merges the waits of a lane that fall on the same pixels, and not across modes', () => {
    const many = Array.from({ length: 300 }, (_, i) => lw(100 + i, 100 + i + 1)) // 300 µs of back-to-back waits: 150 px
    const [row] = queueLayout([{ key: 'a', waits: many }], axis)
    expect(row.bars).toHaveLength(1)
    expect(row.bars[0]).toMatchObject({ x: 50, w: 150, n: 300 })
    const [mixed] = queueLayout([{ key: 'a', waits: [lw(100, 101, 4), lw(101, 102, 6)] }], axis)
    expect(mixed.bars.map((b) => [b.mode, b.n])).toEqual([[4, 1], [6, 1]])
  })

  it('clips to the axis and leaves out the waits outside it', () => {
    const [row] = queueLayout([{ key: 'a', waits: [lw(0, 100), lw(50, 400), lw(900, 2000)] }], { ...axis, from: 200, to: 1200 })
    expect(row.bars.map((b) => [b.x, b.w])).toEqual([[0, 100], [350, 150]])
    expect(row.lanes).toBe(2)
  })

  it('keeps every bar inside the strip however many wait at once', () => {
    for (const n of [4, 5, 14, 15, 20, 60, 500]) {
      const waits = Array.from({ length: n }, (_, i) => lw(100 + i, 900 + i))
      for (const rowH of [24, 22, 12]) {
        const [row] = queueLayout([{ key: 'a', waits }], { ...axis, rowH })
        expect(row.lanes).toBe(n)
        expect(row.rows).toBeLessThanOrEqual(n)
        expect(row.bars.reduce((s, b) => s + b.n, 0)).toBe(n) // every wait is in a bar
        expect(row.bars.every((b) => b.y >= 1 && b.y + b.h <= rowH - 1 + 1e-9 && b.h >= 1)).toBe(true)
      }
    }
    // 20 at once in 24 px: 14 rows of 22 / 14 px; lanes that share a row are one bar
    const [row] = queueLayout([{ key: 'a', waits: Array.from({ length: 20 }, (_, i) => lw(100 + i, 900 + i)) }], { ...axis, rowH: 24 })
    expect([row.lanes, row.rows, row.bars.length]).toEqual([20, 14, 14])
    expect(Math.max(...row.bars.map((b) => b.y + b.h))).toBeLessThanOrEqual(23)
  })

  it('draws nothing on an axis without a length or a width', () => {
    const r = [{ key: 'a', waits: [lw(0, 100)] }]
    expect(queueLayout(r, { ...axis, to: 0 })[0].bars).toEqual([])
    expect(queueLayout(r, { ...axis, width: 0 })[0].bars).toEqual([])
  })
})

describe('offsetTicks', () => {
  it('counts nice steps from the origin, on the axis only', () => {
    // the queue's axis: from the first arrival
    expect(offsetTicks(1000, 451000, 1000)).toEqual({ step: 100000, ticks: [0, 100000, 200000, 300000, 400000].map((us) => ({ at: us / 450000, us })) })
    // the release axis: the first release is 250 µs into it, so one tick lies before the origin
    const z = offsetTicks(9750, 11350, 10000)
    expect(z.step).toBe(500)
    expect(z.ticks.map((t) => t.us)).toEqual([0, 500, 1000])
    expect(z.ticks[0].at).toBeCloseTo(250 / 1600)
    expect(offsetTicks(9000, 11000, 10000, 4).ticks.map((t) => t.us)).toEqual([-1000, -500, 0, 500, 1000])
    expect(offsetTicks(5, 5, 5).ticks).toEqual([])
  })
})

describe('freshAnswer', () => {
  it('shows no answer of another scope while this one loads, and keeps a live refresh', () => {
    const w: LockWaits = { total: 1, us: 1, partial: false, rows: [] }
    expect(freshAnswer({ data: w, stale: true })).toBeUndefined()
    expect(freshAnswer({ data: w, stale: false })).toBe(w)
    expect(freshAnswer<LockWaits | null>({ data: null, stale: false })).toBeNull() // "not available" stays that
    expect(freshAnswer<LockWaits>({ data: undefined, stale: false })).toBeUndefined()
  })
})
