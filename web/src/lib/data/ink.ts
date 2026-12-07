// The ink of a label drawn on a coloured fill (a segment of the response-time bar, of a statement's profile bar): white or dark,
// whichever contrasts more with the fill as it is drawn (WCAG 2 contrast of the relative luminances), so a label reads on every role
// colour and every lighter shade of it (eventshades.ts) in both themes. Pure: the colours come in as CSS strings.

export type RGB = readonly [number, number, number] // sRGB channels, 0–255

/** OKLCH (L 0–1, C, h in degrees) to sRGB 0–255, clipped to the gamut. */
export function oklchToRgb(l: number, c: number, h: number): RGB {
  const a = c * Math.cos((h * Math.PI) / 180), b = c * Math.sin((h * Math.PI) / 180)
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  const lin = [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ]
  const enc = (v: number) => { const x = Math.min(1, Math.max(0, v)); return 255 * (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055) }
  return [enc(lin[0]), enc(lin[1]), enc(lin[2])]
}

const num = (s: string, pct = 1) => (s.endsWith('%') ? (parseFloat(s) / 100) * pct : s === 'none' ? 0 : parseFloat(s))

/**
 * A CSS colour as the browser computes it (`rgb(…)`, `rgba(…)`, `color(srgb …)`, `oklch(…)`) or a hex colour, to sRGB; null for
 * anything else. Alpha is ignored: the fills are opaque.
 */
export function parseColor(css: string): RGB | null {
  const s = css.trim().toLowerCase()
  const hex = /^#([0-9a-f]{6}|[0-9a-f]{3})$/.exec(s)
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((d) => d + d).join('') : hex[1]
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  const fn = /^([a-z]+)\(([^)]*)\)$/.exec(s)
  if (!fn) return null
  const args = fn[2].split('/')[0].trim().split(/[\s,]+/).filter(Boolean)
  switch (fn[1]) {
    case 'rgb': case 'rgba':
      return args.length >= 3 ? [num(args[0], 255), num(args[1], 255), num(args[2], 255)] : null
    case 'color':
      return args[0] === 'srgb' && args.length >= 4 ? [255 * num(args[1]), 255 * num(args[2]), 255 * num(args[3])] : null
    case 'oklch':
      return args.length >= 3 ? oklchToRgb(num(args[0]), num(args[1], 0.4), num(args[2])) : null
    default:
      return null
  }
}

/** `a` mixed toward `b` by `t` (0 = a, 1 = b), channel by channel in sRGB (CSS `color-mix(in srgb, a (1-t), b)`). */
export function mixRgb(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

/** WCAG 2 relative luminance. */
export function luminance(c: RGB): number {
  const lin = (v: number) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4 }
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2])
}

/** WCAG 2 contrast ratio of two colours, 1 to 21. */
export function contrast(a: RGB, b: RGB): number {
  const x = luminance(a), y = luminance(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

/** The two inks a label on a fill can take: white and the dark of `.ink-dark` (oklch(20% 0.02 240), app.css). */
export const LIGHT_INK: RGB = [255, 255, 255]
export const DARK_INK: RGB = oklchToRgb(0.2, 0.02, 240)

/** The ink of a label on `fill`: the one of the two that contrasts more with it. */
export function inkOn(fill: RGB): 'light' | 'dark' {
  return contrast(fill, DARK_INK) > contrast(fill, LIGHT_INK) ? 'dark' : 'light'
}
