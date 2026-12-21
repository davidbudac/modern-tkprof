// The memory-error views, on the engine's own readings: the SGA memory summary (an ORA-04031 incident, a dump on request) and the PGA summary of a process over
// pga_aggregate_limit (internal/diag/testdata/snap/diag_*.readings.json.txt).
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { holdsNode, memoryDiagSource, type DiagFile, type DiagNode, type DiagReading, type DiagSource } from '../../../data/diag'
import { readingUiOf } from '../../../data/diagheap'
import { normalizeSgaSummary, READING_KEYS } from '../../../data/diagreadings'
import { CallStackView } from './callstack'
import { readingView } from './index'
import { PgaSummaryView } from './pga'
import { initSgaUi, SgaSummaryView } from './sga'

const path = (n: string) => fileURLToPath(new URL(`../../../../../../internal/diag/testdata/snap/diag_${n}.readings.json.txt`, import.meta.url))
const HAS = existsSync(path('ora4031_head'))
/** The reading of a kind in a snapshot: its JSON after "== kind from-to"; the marks "... N more" a snapshot cuts long lists with are taken out. */
function load(n: string, kind: string): DiagReading {
  const t = readFileSync(path(n), 'utf8')
  const at = t.indexOf(`== ${kind} `)
  const from = t.indexOf('\n', at)
  const to = t.indexOf('\n== ', from)
  const cut = (v: unknown): unknown => (Array.isArray(v) ? v.filter((x) => typeof x !== 'string' || !/^\.\.\. /.test(x)).map(cut) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x)])) : v)
  return cut(JSON.parse(t.slice(from, to < 0 ? undefined : to))) as DiagReading
}

const file: DiagFile = { name: 'd.trc', lines: 90000, release: '', version: '19.27.0.0.0', tested: true, records10046: 0, sections: [], unplaced: 0, outline: [], outlineTotal: 0 }
const sourceWith = (): DiagSource => memoryDiagSource(file, {}, ['x'])
function draw(r: DiagReading, view = SgaSummaryView, source = sourceWith()): string {
  const node = { id: 'n:1', kind: r.kind, title: '', from: 1, to: 2, lines: 2, hasChildren: true, reading: r.kind } as DiagNode
  return renderToStaticMarkup(createElement(view, { node, reading: r, source, goLine: () => {}, selectNode: () => {} }))
}
const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ')

describe.skipIf(!HAS)('the SGA memory summary', () => {
  it('is registered', () => { expect(readingView('sga-summary')).toBe(SgaSummaryView) })

  it('has only keys the twin declares', () => {
    const walk = (type: string, o: object) => {
      const k = READING_KEYS[type]
      for (const key of Object.keys(o)) expect([...k.req, ...k.opt], `${type}.${key}`).toContain(key)
      for (const key of k.req) expect(o, `${type} lacks ${key}`).toHaveProperty(key)
    }
    for (const n of ['ora4031_head', 'sga_summary']) {
      const raw = load(n, 'sga-summary')
      walk('SGASummary', raw)
      const r = normalizeSgaSummary(raw)
      if (r.error) walk('MemError', r.error)
      if (r.request) walk('SGARequest', r.request)
      r.names.forEach((x) => walk('SGAName', x)); r.pdbs.forEach((x) => walk('SGAPDB', x)); r.extents.forEach((x) => walk('SGAExtents', x)); r.reserved.forEach((x) => walk('SGAReserved', x))
      r.pools.forEach((p) => { walk('SGAPool', p); p.rows.forEach((u) => walk('SGAUse', u)) }); r.components.forEach((x) => walk('SGAComponent', x)); r.checks.forEach((x) => walk('HeapCheck', x))
      if (r.stateObjects) { walk('SGAStateObj', r.stateObjects); r.stateObjects.rows.forEach((x) => walk('SGAStateRow', x)) }
    }
  })

  it('says what was asked for, from where, and how much was free', () => {
    const t = text(draw(load('ora4031_head', 'sga-summary')))
    expect(t).toContain('SGA memory summary (ORA-04031)')
    expect(t).toContain('ORA-04031: unable to allocate 40 bytes of shared memory')
    expect(t).toContain('40 bytes for tmp')
    expect(t).toMatch(/From the heap SQLA 70 ?, which takes its memory from sub-pool 1, duration 3/)
    expect(t).toContain('291,861,752 bytes, 25.6% of the shared pool')
    expect(t).toContain('Free memory is one number for the whole pool')
    expect(t).toContain('the heap of the request takes its memory here')
    expect(t).toContain('the dump stops before its end line')
  })

  it('checks the list by name against the extents and shows it with its container', () => {
    const t = text(draw(load('ora4031_head', 'sga-summary')))
    expect(t).toContain("Allocations by name, with the smaller ones, sum to 1,140,850,688 bytes: matches the dump's extents of the pool.")
    expect(t).toContain("Extents by sub-pool and duration sum to 68 : matches the dump's total extent count.")
    expect(t).toMatch(/SQLA 3 331,329,768 29\.0%/)
    expect(t).toMatch(/free memory – 291,861,752 25\.6%/)
  })

  it('limits the list to a container and keeps that with the node', () => {
    const src = sourceWith()
    readingUiOf(src).set('n:1', { ...initSgaUi(), pdb: 3 })
    const h = draw(load('ora4031_head', 'sga-summary'), SgaSummaryView, src)
    const list = text(h.slice(h.indexOf('aria-label="The shared pool by name"'), h.indexOf('aria-label="The shared pool by container"')))
    expect(list).toMatch(/SQLA 3 331,329,768/)
    expect(list).not.toMatch(/SQLA 1 261,107,816/)
    expect(list).not.toContain('free memory')
  })

  it('has no request and no error for a dump taken on request, and shows the reserved memory per duration', () => {
    const t = text(draw(load('sga_summary', 'sga-summary')))
    expect(t).not.toContain('ORA-04031')
    expect(t).not.toContain('Asked for')
    expect(t).toContain('The shared pool by name')
    expect(t).toContain('The reserved lists')
  })
})

describe.skipIf(!HAS)('the memory tables of an incident, from its call stack reading', () => {
  it('are a link where the source has them, and plain text that says so in a report that does not', () => {
    const r = load('ora4031_head', 'incident')
    expect(draw(r, CallStackView)).toMatch(/<button[^>]*>SGA memory summary \(ORA-04031\)<\/button>/)
    const report = memoryDiagSource(file, {}, ['x'], { digest: true })
    expect(holdsNode(report, 'sga-summary:45-3251:1:80')).toBe(false)
    const h = draw(r, CallStackView, report)
    expect(h).not.toMatch(/<button[^>]*>SGA memory summary/)
    expect(text(h)).toContain('SGA memory summary (ORA-04031) (its reading is not in this report)')
  })
})

describe.skipIf(!HAS)('the PGA summary of a process over pga_aggregate_limit', () => {
  it('says what the process allocated, that it was not interrupted, and whose limit it is', () => {
    const h = draw(load('pga_limit', 'pga-summary'), PgaSummaryView)
    const t = text(h)
    expect(t).toContain('Process has gone over pga_aggregate_limit')
    expect(t).toContain('65,536 bytes')
    expect(t).toContain('OS process 81148 : 0 MB tunable, 6 MB untunable, 0 MB freeable')
    expect(t).toContain('no: the dump has no line that says ORA-04036 was signalled')
    expect(t).toContain("The limit is the instance's.")
  })
})
