/** Stable settings and backup IDs, in the order shown in Appearance. */
export const THEMES = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'sand', label: 'Sand' },
  { id: 'glacier', label: 'Glacier' },
  { id: 'dark', label: 'Dark' },
  { id: 'midnight', label: 'Midnight' },
  { id: 'plum', label: 'Plum' },
  { id: 'graphite', label: 'Graphite' },
] as const

export type Theme = typeof THEMES[number]['id']

export function isTheme(value: unknown): value is Theme {
  return THEMES.some(({ id }) => id === value)
}
