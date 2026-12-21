import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { TraceDoc } from './doc'
import type { RawDocument } from './types'
import { clockOffsetUs, distinctParts, laneScope, sessionLanes } from './sessionlanes'
import { effectiveContexts } from './fileset'
import { LocalSource } from './source'
import { contextStats } from './ctxstats'

const load = async (name: string) => {
  const raw = JSON.parse(gunzipSync(readFileSync(fileURLToPath(new URL(`./testdata/findings-${name}.json.gz`, import.meta.url)))).toString('utf8'))
  return TraceDoc.fromRaw(raw.doc as RawDocument)
}
const all = { window: null, files: null, contexts: null, events: null, includeIdle: true }

// testdata/sets/workload: 4 sessions with time, 8 PX slave processes attached to the report session, a 2-file chain
describe('the session lanes of a set', () => {
  it('give each session one lane, in order of its first call, and leave the attached PX slaves to their coordinator', async () => {
    const doc = await load('workload')
    const sl = sessionLanes(doc, all, 25)
    const names = sl.lanes.map((l) => l.label.replace(/^\S+ · /, ''))
    expect(names).toEqual(['22604_mtk_wl_orders', '22606_mtk_wl_admin', '22608_mtk_wl_batch', '22610_mtk_wl_report']) // less their shared cdb1_ora_
    expect(sl.rest).toBeNull()
    expect(sl.otherClocks).toBe(0)
    // the batch chain is one session: both files' contexts in its lane
    const batch = sl.lanes[2]
    expect(new Set([...batch.contexts].map((id) => doc.contexts[id].fileIdx))).toEqual(new Set([2, 3]))
    for (const l of sl.lanes) for (const id of l.contexts) expect(doc.contexts[id].px).toBeFalsy()
  })

  it('fold the shorter sessions past the cap into one lane', async () => {
    const doc = await load('workload')
    const sl = sessionLanes(doc, all, 2)
    expect(sl.lanes).toHaveLength(2)
    expect(sl.lanes[0].label).toContain('orders') // the longest session (3.8 s)
    expect(sl.rest?.label).toBe('2 other sessions')
  })

  it('a session alone draws only its own CPU and waits', async () => {
    const doc = await load('workload')
    const src = new LocalSource(doc)
    const cs = contextStats(doc)
    const sum = (a: Float64Array) => a.reduce((x, y) => x + y, 0)
    // the views' scope has contexts, files and a window of its own: none of them may replace the lane's
    const everything = { ...all, files: new Set([0]), contexts: new Set(doc.contexts.map((_, id) => id)), window: { startTim: 1, endTim: 2 } }
    for (const lane of sessionLanes(doc, all, 25).lanes) {
      const own = src.timeline(1000, laneScope(lane, everything))!
      const cpu = [...lane.contexts].reduce((a, id) => a + cs[id].cpu, 0) // its top-level calls' CPU
      expect(sum(own.cpu), lane.label).toBeLessThanOrEqual(cpu + 1) // a bucket's CPU is cut to what its waits leave free
      expect(sum(own.cpu), lane.label).toBeGreaterThan(0)
    }
  })

  it('stay on one tim clock of a set traced across two instance starts', async () => {
    const doc = await load('two_boots')
    const sl = sessionLanes(doc, all, 25)
    expect(sl.lanes).toHaveLength(1)
    expect(sl.otherClocks).toBe(1)
    const second = sessionLanes(doc, { contexts: effectiveContexts(doc, new Set([1]), null) }, 25)
    expect(second.clock).toBe(1)
    expect(second.otherClocks).toBe(0)
    const f = doc.file.files!
    expect(clockOffsetUs(doc, 1)).toBe(f[1].firstWallUs - f[1].firstTim)
    expect(clockOffsetUs(doc, 0)).toBe(f[0].firstWallUs - f[0].firstTim)
  })

  it('name each lane by the part of its file name the others do not share', () => {
    expect(distinctParts(['cdb1_ora_1160768_mtk_demo_pool', 'cdb1_ora_1160770_mtk_demo_pool'])).toEqual(['1160768', '1160770'])
    expect(distinctParts(['pinx_worker_w01', 'pinx_worker_w06', 'pinx_worker_w11'])).toEqual(['w01', 'w06', 'w11'])
    expect(distinctParts(['a_x', 'a_x'])).toEqual(['a_x', 'a_x']) // one name: whole
    expect(distinctParts(['x_a_y', 'x_y'])).toEqual(['x_a_y', 'x_y']) // one would be empty: whole
  })
})
