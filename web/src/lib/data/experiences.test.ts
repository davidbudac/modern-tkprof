import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { TraceDoc } from './doc'
import type { RawDocument } from './types'
import { experiencesOf, experienceScope, longestExperiences, type Experiences } from './experiences'
import { scopeResponse } from './response'

// The twin of internal/analyze ExperiencesOn: testdata/experiences-case.json holds its answers for the trace sets of the
// findings documents (go test ./internal/analyze -run TestExperiencesCaseCurrent -update-experiences-case rewrites it).
const dir = fileURLToPath(new URL('./testdata/', import.meta.url))
const loadDoc = (name: string) => TraceDoc.fromRaw((JSON.parse(gunzipSync(readFileSync(`${dir}findings-${name}.json.gz`)).toString('utf8')) as { doc: RawDocument }).doc)
const cases = JSON.parse(readFileSync(`${dir}experiences-case.json`, 'utf8')) as Record<string, { thinkUs: number; contexts: number[] | null; expect: Experiences }[]>

describe('experiencesOf equals analyze.ExperiencesOn', () => {
  for (const [name, runs] of Object.entries(cases)) {
    it(name, async () => {
      const doc = await loadDoc(name)
      for (const r of runs) {
        const got = experiencesOf(doc, r.thinkUs, r.contexts ? new Set(r.contexts) : null)
        expect(got, `${name} think ${r.thinkUs} contexts ${r.contexts}`).toEqual(r.expect)
        // an experience's scope has its response time
        for (const e of got.list.slice(0, 20)) expect(scopeResponse(doc, experienceScope(got, e)).responseUs).toBe(e.responseUs)
      }
    })
  }
  it('an empty context set has none; the longest first', async () => {
    const doc = await loadDoc('two_boots')
    expect(experiencesOf(doc, 1000, new Set()).count).toBe(0)
    const x = experiencesOf(doc, 1000, null)
    const l = longestExperiences(x, 3)
    expect(l.list.map((e) => e.responseUs)).toEqual([...x.list].map((e) => e.responseUs).sort((a, b) => b - a).slice(0, 3))
    expect(l.count).toBe(x.count)
  })
})
