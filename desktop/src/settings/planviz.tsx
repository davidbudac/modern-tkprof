import { useMemo, type ReactNode } from 'react'
import { DEFAULT_PLAN_VIZ, LINK_LIMITS, PlanVizContext, type PlanVizShell, type PlanVizTarget } from '@lib'
import { inApp, isWindows, openExternalUrl, openPlanVizWindow } from '../platform'
import { useWorkspace } from '../workspace/WorkspaceProvider'
import { useSettings, type Settings } from './settings'

/** The origin of the built-in visualizer's window: an origin of its own (its storage stays across launches; not the app's). */
export const BUILTIN_WINDOW = 'mtkprof://planviz/'

export interface PlanVizEnv {
  inApp: boolean
  windows: boolean
  openWindow(fragment: string): Promise<void>
  openExternal(url: string): Promise<void>
  configure?(): void
}

/**
 * Where "Open in plan viz" sends a plan, from the settings (docs/DESIGN.md § Plans): the built-in visualizer in an app window (no
 * length limit worth the name; "Copy link" copies the hosted link, the window's own works only in the app), or the hosted one or a
 * custom URL in the system browser (Windows hands at most about 2,000 characters to it). Custom without a URL is the built-in one.
 * The dev browser mode has no app window: its built-in is the hosted copy, in a new tab.
 */
export function desktopPlanViz(s: Pick<Settings, 'planViz' | 'planVizUrl'>, env: PlanVizEnv): PlanVizTarget {
  const configure = env.configure
  const external = env.windows
    ? { maxLink: LINK_LIMITS.windowsShell, limitWhy: 'Windows, handing a link to the browser,', open: env.openExternal }
    : { maxLink: LINK_LIMITS.browser, limitWhy: 'the system browser', open: env.openExternal }
  const kind = s.planViz === 'custom' && !s.planVizUrl ? 'builtin' : s.planViz
  if (kind === 'custom') return { kind, base: s.planVizUrl, from: 'Settings', ...external, configure }
  if (kind === 'hosted') return { kind, base: DEFAULT_PLAN_VIZ, from: 'Settings', ...external, configure }
  if (!env.inApp) return { kind: 'builtin', base: DEFAULT_PLAN_VIZ, from: 'Settings; the dev browser mode opens the hosted copy', ...external, configure }
  return {
    kind: 'builtin', base: BUILTIN_WINDOW, from: 'Settings', maxLink: LINK_LIMITS.appWindow, limitWhy: 'the app window', shareBase: DEFAULT_PLAN_VIZ,
    open: (url) => env.openWindow(url.slice(url.indexOf('#'))), configure,
  }
}

/** Scrolls Settings to the plan visualizer once the page is on screen (a frame or two after `go`). */
function showSettingsPlanViz(tries = 5) {
  requestAnimationFrame(() => {
    const el = document.getElementById('settings-planviz')
    if (el) el.scrollIntoView({ block: 'start' })
    else if (tries > 0) showSettingsPlanViz(tries - 1)
  })
}

/** Gives every plan block of the app the visualizer of the settings, applied at once (no engine restart). */
export function PlanVizProvider({ children }: { children: ReactNode }) {
  const { settings } = useSettings()
  const ws = useWorkspace()
  const value = useMemo<PlanVizShell>(() => ({
    target: desktopPlanViz(settings, {
      inApp, windows: isWindows, openWindow: openPlanVizWindow, openExternal: openExternalUrl,
      configure: () => { ws.go({ kind: 'page', id: 'settings' }); showSettingsPlanViz() },
    }),
  }), [settings.planViz, settings.planVizUrl, ws]) // eslint-disable-line react-hooks/exhaustive-deps
  return <PlanVizContext.Provider value={value}>{children}</PlanVizContext.Provider>
}
