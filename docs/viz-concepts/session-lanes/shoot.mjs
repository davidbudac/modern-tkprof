// node shoot.mjs <session-lanes.html> <out-prefix>: full-page PNGs, light and dark.
import { chromium } from '/Users/davidbudac/.claude/skills/deck-to-pptx/node_modules/playwright/index.mjs'
const [page, out] = process.argv.slice(2)
const b = await chromium.launch({ executablePath: process.env.HOME + '/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell' })
for (const scheme of ['light', 'dark']) {
  const p = await b.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: scheme })
  const errs = []
  p.on('pageerror', (e) => errs.push(String(e)))
  p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()) })
  await p.goto('file://' + page)
  await p.evaluate(() => document.fonts.ready)
  await p.screenshot({ path: `${out}-${scheme}.png`, fullPage: true })
  for (const [i, sel] of [[1, 'section:nth-of-type(1)'], [2, 'section:nth-of-type(2)'], [3, 'section:nth-of-type(3)']]) {
    await p.locator(sel).screenshot({ path: `${out}-${scheme}-s${i}.png` })
  }
  if (errs.length) console.log(scheme, 'errors:', errs.join('\n'))
}
await b.close()
console.log('ok')
