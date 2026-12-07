import { describe, expect, it } from 'vitest'
import { DEFAULT_PLAN_VIZ, LINK_LIMITS } from '@lib'
import { BUILTIN_WINDOW, desktopPlanViz, type PlanVizEnv } from './planviz'
import { planVizSettings } from './settings'

const opened: string[] = []
const env = (o: Partial<PlanVizEnv> = {}): PlanVizEnv => ({
  inApp: true,
  windows: false,
  openWindow: async (f) => { opened.push(`window ${f}`) },
  openExternal: async (u) => { opened.push(`external ${u}`) },
  ...o,
})

describe('desktopPlanViz', () => {
  it('opens the built-in visualizer in an app window with the fragment only, and copies the hosted link', async () => {
    const t = desktopPlanViz({ planViz: 'builtin', planVizUrl: '' }, env())
    expect(t).toMatchObject({ kind: 'builtin', base: BUILTIN_WINDOW, maxLink: LINK_LIMITS.appWindow, shareBase: DEFAULT_PLAN_VIZ, from: 'Settings' })
    opened.length = 0
    await t.open!(`${BUILTIN_WINDOW}#gz=AAAA`)
    expect(opened).toEqual(['window #gz=AAAA'])
  })
  it('sends the hosted one and a custom URL to the system browser, with the Windows limit on Windows', async () => {
    expect(desktopPlanViz({ planViz: 'hosted', planVizUrl: '' }, env())).toMatchObject({ kind: 'hosted', base: DEFAULT_PLAN_VIZ, maxLink: LINK_LIMITS.browser })
    expect(desktopPlanViz({ planViz: 'hosted', planVizUrl: '' }, env({ windows: true }))).toMatchObject({ maxLink: LINK_LIMITS.windowsShell })
    const t = desktopPlanViz({ planViz: 'custom', planVizUrl: 'http://localhost:5173/' }, env())
    expect(t).toMatchObject({ kind: 'custom', base: 'http://localhost:5173/' })
    expect(t.shareBase).toBeUndefined()
    opened.length = 0
    await t.open!('http://localhost:5173/#gz=B')
    expect(opened).toEqual(['external http://localhost:5173/#gz=B'])
  })
  it('falls back to the built-in one for Custom without a URL', () => {
    expect(desktopPlanViz({ planViz: 'custom', planVizUrl: '' }, env())).toMatchObject({ kind: 'builtin', base: BUILTIN_WINDOW })
  })
  it('has no app window in the dev browser mode: the hosted copy in a tab', () => {
    expect(desktopPlanViz({ planViz: 'builtin', planVizUrl: '' }, env({ inApp: false }))).toMatchObject({ kind: 'builtin', base: DEFAULT_PLAN_VIZ })
  })
})

describe('planVizSettings', () => {
  it('defaults to the built-in visualizer', () => {
    expect(planVizSettings(undefined, '')).toEqual({ planViz: 'builtin', planVizUrl: '' })
  })
  it('keeps an older URL setting (the engine\'s -plan-viz-url) as Custom, the hosted URL as Hosted', () => {
    expect(planVizSettings(undefined, 'http://localhost:5173/')).toEqual({ planViz: 'custom', planVizUrl: 'http://localhost:5173/' })
    expect(planVizSettings(undefined, DEFAULT_PLAN_VIZ)).toEqual({ planViz: 'hosted', planVizUrl: DEFAULT_PLAN_VIZ })
  })
  it('keeps a stored kind and drops a URL that is not http(s)', () => {
    expect(planVizSettings('hosted', 'http://x.example/')).toEqual({ planViz: 'hosted', planVizUrl: 'http://x.example/' })
    expect(planVizSettings('custom', 'javascript:alert(1)')).toEqual({ planViz: 'custom', planVizUrl: '' })
    expect(planVizSettings('bogus', 'file:///x')).toEqual({ planViz: 'builtin', planVizUrl: '' })
  })
})
