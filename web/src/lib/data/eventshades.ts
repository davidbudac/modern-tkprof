// One colour per wait event on the Overview: the response-time bar, its ledger, the lanes' wait strip, its table and the by-event
// chart all draw an event in the same colour. An event takes its class's colour (`--c-<role>`); the second, third ... event of
// the same class a lighter shade of it, ranked by time over the scope without the window, so a window or a zoom never
// recolours an event.
import type { Role } from '../components/colors'

/** The k-th shade of a role as CSS: its colour, then 20% more of the surface per step, at most 60% (`tokenShade` for the canvas). */
export function shadeCss(role: Role, k: number): string {
  if (k <= 0) return `var(--c-${role})`
  const t = Math.min(60, 20 * k)
  // srgb: the same mix as tokenShade's channel by channel one, so the canvas chart and the CSS bars agree
  return `color-mix(in srgb, var(--c-${role}) ${100 - t}%, var(--surface-raised))`
}

/** Each event's rank within its role, biggest first (0 = the role's own colour). Items without time get no rank. */
export function shadeRanks(items: Iterable<{ event: number; role: Role; us: number }>): Map<number, number> {
  const byRole = new Map<Role, { event: number; us: number }[]>()
  for (const it of items) {
    if (it.event < 0 || !(it.us > 0)) continue
    const l = byRole.get(it.role)
    if (l) l.push(it); else byRole.set(it.role, [it])
  }
  const out = new Map<number, number>()
  for (const l of byRole.values()) l.sort((a, b) => b.us - a.us || a.event - b.event).forEach((it, k) => out.set(it.event, k))
  return out
}

/**
 * The ledger's order as series keys of the timeline chart: by event `cpu` and `ev<event>`, biggest first; by class `cpu` and the
 * roles, a class by the sum of its events. The chart's legend follows it, so it reads in the order of the bar above it.
 */
export function ledgerOrder(rows: Iterable<{ kind: string; event: number; role: Role; us: number }>, by: 'event' | 'class'): Map<string, number> {
  const sums = new Map<string, number>()
  for (const r of rows) {
    if (r.kind === 'unaccounted' || !(r.us > 0)) continue
    const key = r.kind === 'cpu' ? 'cpu' : by === 'event' ? `ev${r.event}` : r.role
    sums.set(key, (sums.get(key) ?? 0) + r.us)
  }
  return new Map([...sums.entries()].sort((a, b) => b[1] - a[1]).map(([key], i) => [key, i]))
}
