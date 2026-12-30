// node shoot.mjs <abs path of page.html> <abs out prefix>: <prefix>-light.png and <prefix>-dark.png of <main>, 2x.
import { chromium } from '/Users/davidbudac/.claude/skills-archive-2026-12-27/claude-skills/deck-to-pptx/node_modules/playwright/index.mjs'
const [page, out] = process.argv.slice(2)
const b = await chromium.launch({ executablePath: process.env.HOME + '/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell' })
for (const scheme of ['light', 'dark']) {
  const p = await b.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: scheme })
  const errs = []
  p.on('pageerror', (e) => errs.push(String(e)))
  p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()) })
  await p.goto('file://' + page)
  await p.evaluate(() => document.fonts.ready)
  await p.locator('main').screenshot({ path: `${out}-${scheme}.png` })
  if (errs.length) console.log(scheme, 'errors:', errs.join('\n'))
}
await b.close()
console.log('ok')
