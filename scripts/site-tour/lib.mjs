import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
export const root = process.env.VERIFY_MTKPROF_ROOT
export const st = Object.fromEntries(fs.readFileSync(`${root}/state.env`, 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, '')] }))
export const R = fileURLToPath(new URL('../../testdata', import.meta.url))
export const view = (s, name) => s.click(`.session-nav .tabs button.tab:has-text("${name}")`, { after: 900 })
export async function openPaths(s, paths, first = false) {
  if (!first) await s.click('button[aria-label="Open a trace"]', { after: 500 })
  await s.page.waitForSelector('.open-screen .actions button.primary:not([disabled])')
  await s.page.fill('#open-path', paths.join('\n'))
  await s.click('form button[type=submit]', { after: 300 })
  await s.page.waitForSelector('.session-nav .tabs button.tab', { timeout: 60000 })
  await s.page.waitForFunction(() => !document.querySelector('.tab-dot.busy'), null, { timeout: 60000 })
  await s.wait(800)
}
