// The parallel execution trace's view, on the engine's own readings (internal/diag/testdata/snap/px_*.readings.json.txt).
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { memoryDiagSource, type DiagFile, type DiagNode, type DiagReading, type DiagSource } from '../../../data/diag'
import { readingUiOf } from '../../../data/diagheap'
import { outcomeText, shareRows, unevenness } from '../../../data/diagpx'
import { normalizePX, READING_KEYS } from '../../../data/diagreadings'
import { readingView } from './index'
import { initPXUi, PXView } from './px'

const path = (n: string) => fileURLToPath(new URL(`../../../../../../internal/diag/testdata/snap/px_trace_${n}.readings.json.txt`, import.meta.url))
const HAS = existsSync(path('downgrade'))
/** The first reading of a snapshot: "== px 33-10736", then its JSON up to the next "== ". */
const load = (n: string): DiagReading => JSON.parse(readFileSync(path(n), 'utf8').split(/^== .*$/m)[1])

const file: DiagFile = { name: 'd.trc', lines: 90000, release: '', version: '19.27.0.0.0', tested: true, records10046: 0, sections: [], unplaced: 0, outline: [], outlineTotal: 0 }
const sourceWith = (): DiagSource => memoryDiagSource(file, {}, ['x'])
function draw(r: DiagReading, source = sourceWith()): string {
  const node = { id: 'px:1', kind: 'px', title: '', from: 1, to: 2, lines: 2, hasChildren: true, reading: 'px' } as DiagNode
  return renderToStaticMarkup(createElement(PXView, { node, reading: r, source, goLine: () => {}, selectNode: () => {} }))
}
const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ')

describe.skipIf(!HAS)('the parallel execution trace reading', () => {
  it('is registered', () => { expect(readingView('px')).toBe(PXView) })

  it('has only keys the twin declares', () => {
    const walk = (type: string, o: object) => {
      if (typeof o === 'string') return // "... 5 more": the snapshot cuts long lists
      const k = READING_KEYS[type]
      for (const key of Object.keys(o)) expect([...k.req, ...k.opt], `${type}.${key}`).toContain(key)
      for (const key of k.req) expect(o, `${type} lacks ${key}`).toHaveProperty(key)
    }
    for (const n of ['downgrade', 'downgrade_p010', 'join', 'queue', 'refused', 'serial', 'trees', 'repeat', '10046']) {
      const r = normalizePX(load(n))
      walk('PXReading', load(n))
      for (const x of r.runs) {
        walk('PXRun', x); if (x.queue) walk('PXQueue', x.queue)
        x.reductions.forEach((v) => walk('PXReduction', v)); x.steps.forEach((v) => walk('PXStep', v)); x.servers.forEach((v) => walk('PXServer', v)); x.objects.forEach((v) => walk('PXObject', v))
        x.work.forEach((v) => { walk('PXWork', v); v.shares.forEach((s) => walk('PXShare', s)) }); x.messages?.forEach((v) => walk('PXCount', v))
      }
    }
  })

  it('says why the degree is lower than asked, in Oracle\'s words, and how the granules were spread', () => {
    const t = text(draw(load('downgrade')))
    expect(t).toContain('Downgraded: 16 requested, ran with 4 in each of 2 server sets.')
    expect(t).toContain("Oracle's reason: DOP downgrade due to insufficient number of processes (code 354)")
    expect(t).toContain('from 16 to 8: not enough slaves 678')
    expect(t).toContain('from 8 to 0: not enough slaves for 2nd set 844')
    expect(t).toContain('parallel_max_servers 40')
    expect(t).toMatch(/P011 16 2,176 30\.8%/)
    expect(t).toContain('no scan of its own')
    expect(t).toContain('Granules handed to the servers sum to 52 : matches the trace\'s number of granules made.')
    expect(t).toContain('Blocks in those granules sum to 7,059 blocks: matches the trace\'s size of the scanned objects.')
    expect(t).toContain('It does not say how many rows a server that joins')
  })

  it('says each outcome', () => {
    const first = (n: string) => outcomeText(normalizePX(load(n)).runs[0])
    expect(first('join')).toBe('Ran with the degree requested: 4 in each of 2 server sets.')
    expect(first('serial')).toBe('Downgraded to serial: 4 requested, no server obtained.')
    expect(first('refused')).toContain('ORA-12827')
    expect(first('downgrade_p010')).toBe('')
    expect(text(draw(load('queue')))).toContain('may queue, 5,306 ms between this line and the start')
  })

  it('reads a server\'s file: its coordinator, and no degree', () => {
    const t = text(draw(load('downgrade_p010')))
    expect(t).toContain('the file of a parallel execution server')
    expect(t).toContain('OS process 810649 on instance 1')
    expect(t).not.toContain('Degree of parallelism')
  })

  it('lists several parallelizers and shows the one chosen', () => {
    const source = sourceWith()
    expect(text(draw(load('trees'), source))).toContain('Ran with the degree requested: 4 in each of 2 server sets.')
    readingUiOf(source).set('px:1', { ...initPXUi(), run: 1 })
    const t = text(draw(load('trees'), source))
    expect(t).toContain('same statement, pxid 1')
    expect(t).toContain('Ran with the degree requested: 2.')
    expect(t).toContain('A further parallelizer of the same statement')
  })

  it('works out shares from blocks, and how uneven the largest is', () => {
    const w = normalizePX(load('downgrade')).runs[0].work[0]
    expect(shareRows(w).reduce((a, b) => a + b.part, 0)).toBeCloseTo(1)
    expect(Math.max(...shareRows(w).map((x) => x.frac))).toBe(1)
    expect(unevenness(w)).toBeCloseTo(1.233, 2)
    expect(unevenness({ ...w, shares: w.shares.slice(0, 1) })).toBeUndefined()
  })
})
