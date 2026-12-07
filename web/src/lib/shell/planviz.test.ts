import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DEFAULT_PLAN_VIZ, LINK_LIMITS, SHARE_WARN_CHARS, type PlanVizTarget } from '../data/planviz'
import { PlanVizActions, PlanVizNote } from '../views/PlanVizActions'
import { copiedMessage, linkOf, linkStatus, openFailedMessage, type PlanVizUi } from './planviz'

const frag = (n: number) => '#gz=' + 'A'.repeat(n)
const browser: PlanVizTarget = { kind: 'hosted', base: DEFAULT_PLAN_VIZ, from: 'default', maxLink: LINK_LIMITS.browser, limitWhy: 'what browsers reliably open' }
// the desktop on Windows, hosted: the system browser through ShellExecute
const windows: PlanVizTarget = { ...browser, from: 'Settings', maxLink: LINK_LIMITS.windowsShell, limitWhy: 'Windows, handing a link to the browser,', open: async () => {} }
// the desktop's built-in window: its own link works only inside the app, "Copy link" copies the hosted one
const appWindow: PlanVizTarget = { kind: 'builtin', base: 'mtkprof://planviz/', from: 'Settings', maxLink: LINK_LIMITS.appWindow, limitWhy: 'the app window', shareBase: DEFAULT_PLAN_VIZ, open: async () => {} }

describe('linkOf', () => {
  it('opens a link within the target\'s limit', () => {
    const l = linkOf(browser, frag(100))
    expect(l).toEqual({ state: 'ok', url: DEFAULT_PLAN_VIZ + frag(100), share: DEFAULT_PLAN_VIZ + frag(100) })
  })
  it('keeps a link too long to open here for copying (Windows: about 2,000 characters)', () => {
    const l = linkOf(windows, frag(3000))
    expect(l.state).toBe('long')
    expect(linkOf(windows, frag(1900)).state).toBe('ok')
  })
  it('has no link beyond what any browser takes', () => {
    expect(linkOf(browser, frag(LINK_LIMITS.appWindow + 10))).toEqual({ state: 'big', chars: DEFAULT_PLAN_VIZ.length + LINK_LIMITS.appWindow + 14 })
  })
  it('copies the hosted link from the app window', () => {
    const l = linkOf(appWindow, frag(10))
    expect(l).toEqual({ state: 'ok', url: 'mtkprof://planviz/' + frag(10), share: DEFAULT_PLAN_VIZ + frag(10) })
  })
})

describe('linkStatus', () => {
  it('says in words why a link does not open, and offers the JSON', () => {
    const s = linkStatus(windows, linkOf(windows, frag(3000)))
    expect(s.copyOff).toBeUndefined()
    expect(s.openOff).toMatch(/takes at most 2,000/)
    expect(s.message).toMatchObject({ tone: 'warn', json: true })
    expect(s.message!.text).toMatch(/too long to open here.*Copy the link.*copy JSON/)
  })
  it('turns both actions off without a link', () => {
    for (const l of [{ state: 'nogzip' as const }, { state: 'big' as const, chars: 3e6 }, { state: 'failed' as const, message: 'boom' }]) {
      const s = linkStatus(browser, l)
      expect(s.openOff).toBeTruthy()
      expect(s.copyOff).toBeTruthy()
      expect(s.message?.json).toBe(true)
    }
    expect(linkStatus(browser, { state: 'nogzip' }).message!.text).toMatch(/CompressionStream/)
  })
  it('is quiet when the link works', () => {
    expect(linkStatus(browser, linkOf(browser, frag(10)))).toEqual({ message: null })
  })
})

describe('messages', () => {
  it('tells the length of a copied link, warns above SHARE_WARN_CHARS, and says when it points elsewhere', () => {
    expect(copiedMessage('x'.repeat(100), 'x'.repeat(100))).toMatchObject({ tone: 'ok', text: 'Link copied (100 characters).' })
    const long = copiedMessage('x'.repeat(SHARE_WARN_CHARS + 1), 'y')
    expect(long.tone).toBe('warn')
    expect(long.text).toMatch(/hosted visualizer.*break in mail and chat/)
    expect(copiedMessage('x', 'x').short).toBe('link copied')
    expect(long.short).toBe('link copied; 2,001 chars may break in mail and chat')
  })
  it('says why opening failed', () => {
    expect(openFailedMessage('Failed to open').text).toMatch(/did not open: Failed to open/)
  })
})

describe('PlanVizActions', () => {
  const ui = (target: PlanVizTarget, fr: string): PlanVizUi => {
    const link = linkOf(target, fr)
    const s = linkStatus(target, link)
    return { target, link, ...s, open() {}, copyLink() {}, copyJson() {} }
  }
  const html = (u: PlanVizUi) => renderToStaticMarkup(createElement('div', null, createElement(PlanVizActions, { ui: u, cfgOpen: false, onCfg() {} }), createElement(PlanVizNote, { ui: u })))

  it('is a plain link where the browser opens it, with Copy link beside it', () => {
    const h = html(ui(browser, frag(10)))
    expect(h).toContain(`href="${DEFAULT_PLAN_VIZ}${frag(10)}"`)
    expect(h).toContain('target="_blank"')
    expect(h).toContain('>Copy link</button>')
    expect(h).not.toContain('plan-note')
  })
  it('is a button where the shell opens it (the desktop)', () => {
    const h = html(ui(appWindow, frag(10)))
    expect(h).not.toContain('href=')
    expect(h).toMatch(/<button[^>]*>Open in plan viz ↗<\/button>/)
  })
  it('shows why it does not open next to the buttons, not only in a tooltip', () => {
    const h = html(ui(windows, frag(3000)))
    expect(h).toMatch(/<button disabled=""[^>]*title="Cannot open: [^"]*2,000[^"]*"[^>]*>Open in plan viz/)
    expect(h).toMatch(/<p class="small plan-note tone-warn" role="status">This plan&#x27;s link is [\d,]+ characters, too long to open here/)
    expect(h).toContain('>Copy JSON</button>')
  })
})
