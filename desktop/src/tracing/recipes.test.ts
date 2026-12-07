import { describe, expect, it } from 'vitest'
import { after, codeParts, groups, plainCode } from './recipes'

const recipes = [...groups, after].flatMap((g) => g.recipes)
const steps = recipes.flatMap((r) => r.steps.map((s) => ({ recipe: r.id, ...s })))

describe('the 10046 cheatsheet', () => {
  it('has unique ids and code in every recipe', () => {
    const ids = recipes.map((r) => r.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const r of recipes) expect(r.steps.length, r.id).toBeGreaterThan(0)
    // a recipe of several steps says what each one does
    for (const r of recipes) if (r.steps.length > 1) for (const s of r.steps) expect(s.label, r.id).toBeTruthy()
  })

  it('never switches trace on and off in one Copy', () => {
    const on = /context forever|trace_enable|wait=true/
    const off = /context off|trace_disable|sql_trace off|\] off/
    for (const s of steps) expect(on.test(s.code) && off.test(s.code), `${s.recipe}: ${s.label}`).toBe(false)
  })

  it('keeps the trailing comments of a block in one column, as copied', () => {
    // the marks take no room: the columns are those of the copied text
    for (const s of steps) {
      const cols = plainCode(s.code)
        .split('\n')
        .map((l) => /^(.*?\S)\s{2,}(?:--|#) /.exec(l))
        .filter((m) => m !== null)
        .map((m) => m[0].length - 3)
      expect(new Set(cols).size, `${s.recipe}: ${s.label}`).toBeLessThanOrEqual(1)
    }
  })

  it('marks the values to change in pairs and copies them without the marks', () => {
    for (const s of steps) {
      const parts = codeParts(s.code)
      parts.forEach((p, i) => {
        if (i % 2) expect(p, s.recipe).not.toBe('')
        else expect(p, s.recipe).not.toMatch(/[«»]/)
      })
      expect(plainCode(s.code)).not.toMatch(/[«»]/)
    }
    expect(codeParts("exec x(session_id => «123», serial_num => «4567»)")).toEqual(['exec x(session_id => ', '123', ', serial_num => ', '4567', ')'])
    expect(plainCode("where s.username = '«SCOTT»';")).toBe("where s.username = 'SCOTT';")
  })
})
