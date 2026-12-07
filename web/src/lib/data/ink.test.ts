import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DARK_INK, LIGHT_INK, contrast, inkOn, mixRgb, oklchToRgb, parseColor, type RGB } from './ink'
import { roleOrder } from '../components/colors'

// the tokens as tokens.css declares them: light-dark(<light>, <dark>)
const css = readFileSync(fileURLToPath(new URL('../styles/tokens.css', import.meta.url)), 'utf8')
function token(name: string): { light: RGB; dark: RGB } {
  const m = new RegExp(`${name}:\\s*light-dark\\((.*)\\);`).exec(css)
  if (!m) throw new Error(`no ${name} in tokens.css`)
  // split at the comma between the two values (not inside oklch(…))
  let depth = 0, at = -1
  for (let i = 0; i < m[1].length; i++) {
    const ch = m[1][i]
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === ',' && depth === 0) { at = i; break }
  }
  const light = parseColor(m[1].slice(0, at)), dark = parseColor(m[1].slice(at + 1))
  if (!light || !dark) throw new Error(`${name}: cannot read ${m[1]}`)
  return { light, dark }
}

const near = (a: RGB, b: RGB) => a.every((v, i) => Math.abs(v - b[i]) < 1.5)

describe('parseColor', () => {
  it('reads what the browser computes and hex', () => {
    expect(parseColor('rgb(42, 120, 214)')).toEqual([42, 120, 214])
    expect(parseColor('rgba(42, 120, 214, 0.5)')).toEqual([42, 120, 214])
    expect(parseColor('#2a78d6')).toEqual([42, 120, 214])
    expect(parseColor('#fff')).toEqual([255, 255, 255])
    expect(near(parseColor('color(srgb 0.5 0.25 1)')!, [127.5, 63.75, 255])).toBe(true)
    expect(near(parseColor('oklch(1 0 0)')!, [255, 255, 255])).toBe(true)
    expect(near(parseColor('oklch(100% 0 none)')!, [255, 255, 255])).toBe(true)
    expect(near(parseColor('oklch(0 0 0)')!, [0, 0, 0])).toBe(true)
    expect(parseColor('var(--c-cpu)')).toBeNull()
    expect(parseColor('hsl(0 0% 50%)')).toBeNull()
  })

  it('converts OKLCH as the browser does (sRGB #2a78d6 is oklch(57.53% 0.1626 255.53))', () => {
    expect(near(oklchToRgb(0.57527, 0.16257, 255.532), [42, 120, 214])).toBe(true)
  })
})

describe('inkOn', () => {
  it('is white on dark fills and dark on light ones', () => {
    expect(inkOn([0, 0, 0])).toBe('light')
    expect(inkOn([98, 80, 214])).toBe('light') // --c-other, light
    expect(inkOn([255, 255, 255])).toBe('dark')
    expect(inkOn([237, 161, 0])).toBe('dark') // --c-commit, light
  })

  it('reads the idle grey of the dark theme in white (the "PL/SQL lock timer" segment), the light theme\'s in dark', () => {
    const idle = token('--c-idle')
    expect(inkOn(idle.dark)).toBe('light')
    expect(inkOn(idle.light)).toBe('dark')
  })

  // every fill a label can sit on: each role's colour and its lighter shades (eventshades.ts: k-th shade = 20 % more of the
  // raised surface per step, at most 60 %), in both themes: the chosen ink contrasts at least as much as the other, and enough
  it.each(['light', 'dark'] as const)('gives every role and event shade a readable label in the %s theme', (theme) => {
    const surface = token('--surface-raised')[theme]
    const worst: string[] = []
    for (const role of roleOrder) {
      for (let k = 0; k <= 3; k++) {
        const fill = mixRgb(token(`--c-${role}`)[theme], surface, Math.min(0.6, 0.2 * k))
        const ink = inkOn(fill)
        const on = contrast(fill, ink === 'dark' ? DARK_INK : LIGHT_INK), off = contrast(fill, ink === 'dark' ? LIGHT_INK : DARK_INK)
        expect(on).toBeGreaterThanOrEqual(off)
        if (on < 4) worst.push(`${role}/${k}: ${on.toFixed(2)}`)
      }
    }
    // at least 4:1 on every fill (on 2026-12-07 the least was 4.3:1, the first shade of commit in the dark theme); the old rule
    // (dark ink on the idle, commit, concurrency and System I/O roles, white on the rest) left 2.1:1 on the dark theme's idle grey
    expect(worst).toEqual([])
  })
})
