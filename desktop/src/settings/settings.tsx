import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { isTheme, type Theme } from './themes'
import { openKV } from '../platform'
import type { EngineOptions } from '../engine'
import { parseProviders, type AssistProvider } from '../assist/providers'
import { planVizKindOf, planVizUrlProblem, type PlanVizKind } from '@lib/data/planviz'

export type BindMode = 'keep' | 'redact' | 'none'
/** what the assistant's tools send of the bind values */
export type AssistBinds = 'mask' | 'keep'
export type { Theme } from './themes'

/** The app's settings, one key each in `settings.json` (store plugin, app data dir). */
export interface Settings {
  /** index cache directory; null = `<app cache dir>/mtkprof` */
  cacheDir: string | null
  /** index cache cap in GiB (the engine's `-cache-cap NG`); null = the engine's default */
  cacheCapGB: number | null
  /** defaults of the open options */
  binds: BindMode
  salt: string
  /** do not re-open last run's traces on start */
  startEmpty: boolean
  /** where "Open in plan viz" sends a plan: the visualizer built into mtkprof (an app window), the hosted one, or `planVizUrl` */
  planViz: PlanVizKind
  /** the custom visualizer's URL (http or https; checked before it is stored); '' = none yet */
  planVizUrl: string
  theme: Theme
  /** the assistant's model providers (no keys: those are asked on use) */
  assistProviders: AssistProvider[]
  assistBinds: AssistBinds
  /** an intent of the assistant (the show tool) waits as a chip in the chat until it is clicked, instead of moving the views at once */
  assistAskBeforeMoving: boolean
  /** ask the GitHub releases for a newer version on start (src/updates/) */
  updateCheck: boolean
  /** a version the start's update toast does not offer ("Skip this version"); '' = none */
  skippedVersion: string
}

export const defaults: Settings = {
  cacheDir: null,
  cacheCapGB: null,
  binds: 'keep',
  salt: '',
  startEmpty: false,
  planViz: 'builtin',
  planVizUrl: '',
  theme: 'system',
  assistProviders: [],
  assistBinds: 'mask',
  assistAskBeforeMoving: false,
  updateCheck: true,
  skippedVersion: '',
}

/** What `engine_start`/`engine_restart` get from the settings. */
export function engineOptionsOf(s: Settings): EngineOptions {
  const o: EngineOptions = {}
  if (s.cacheDir) o.cacheDir = s.cacheDir
  if (s.cacheCapGB && s.cacheCapGB > 0) o.cacheCap = `${s.cacheCapGB}G`
  return o
}

export const sameEngineOptions = (a: EngineOptions | undefined, b: EngineOptions | undefined) =>
  (a?.cacheDir ?? '') === (b?.cacheDir ?? '') &&
  (a?.cacheCap ?? '') === (b?.cacheCap ?? '')

const FILE = 'settings.json'

async function loadSettings(): Promise<Settings> {
  const kv = await openKV(FILE)
  const s: Settings = { ...defaults }
  for (const k of Object.keys(defaults) as (keyof Settings)[]) {
    const v = await kv.get(k)
    if (v !== undefined && v !== null && typeof v === typeof defaults[k]) (s as unknown as Record<string, unknown>)[k] = v
    else if (v !== undefined && defaults[k] === null) (s as unknown as Record<string, unknown>)[k] = v
  }
  if (!isTheme(s.theme)) s.theme = defaults.theme
  const p = parseProviders(s.assistProviders)
  if (p.problems.length) console.warn('settings: assistant providers:', p.problems.join('; '))
  s.assistProviders = p.providers
  if (s.assistBinds !== 'mask' && s.assistBinds !== 'keep') s.assistBinds = defaults.assistBinds
  Object.assign(s, planVizSettings(await kv.get('planViz'), s.planVizUrl))
  return s
}

/**
 * The visualizer settings from what is stored: a known kind, a custom URL only when it is a web URL. Before 0.10 there was only
 * `planVizUrl`, the engine's `-plan-viz-url` ('' = the hosted one): a stored URL is kept as the custom one (the hosted URL as Hosted).
 */
export function planVizSettings(kind: unknown, url: string): Pick<Settings, 'planViz' | 'planVizUrl'> {
  const u = planVizUrlProblem(url) === null ? url.trim() : ''
  if (kind === 'builtin' || kind === 'hosted' || kind === 'custom') return { planViz: kind, planVizUrl: u }
  if (u) return { planViz: planVizKindOf(u) === 'hosted' ? 'hosted' : 'custom', planVizUrl: u }
  return { planViz: defaults.planViz, planVizUrl: '' }
}

/** Applies the theme to the document (the lib's tokens follow `data-theme`, or the system without it).
 *  System follows the computer, with Graphite as its dark palette; returns the cleanup of that listener. */
function applyTheme(t: Theme): (() => void) | undefined {
  const root = document.documentElement
  if (t !== 'system') {
    root.setAttribute('data-theme', t)
    return
  }
  const dark = matchMedia('(prefers-color-scheme: dark)')
  const follow = () => (dark.matches ? root.setAttribute('data-theme', 'graphite') : root.removeAttribute('data-theme'))
  follow()
  dark.addEventListener('change', follow)
  return () => dark.removeEventListener('change', follow)
}

interface SettingsApi {
  settings: Settings
  update(patch: Partial<Settings>): void
}

const Ctx = createContext<SettingsApi | null>(null)

/** Loads the settings before rendering `children` (the engine starts with them). */
export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<Settings | null>(null)
  useEffect(() => {
    loadSettings().then(setSettings, (e) => {
      console.error('settings:', e)
      setSettings({ ...defaults })
    })
  }, [])
  useEffect(() => {
    if (settings) return applyTheme(settings.theme)
  }, [settings?.theme])
  const update = useCallback((patch: Partial<Settings>) => {
    setSettings((s) => (s ? { ...s, ...patch } : s))
    void openKV(FILE).then(async (kv) => {
      for (const [k, v] of Object.entries(patch)) await kv.set(k, v)
    })
  }, [])
  const value = useMemo(() => (settings ? { settings, update } : null), [settings, update])
  if (!value) return null
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useSettings(): SettingsApi {
  const s = useContext(Ctx)
  if (!s) throw new Error('no SettingsProvider above this component')
  return s
}
