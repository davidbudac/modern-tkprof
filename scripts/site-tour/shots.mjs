// Site screenshots of the five views of v0.13.0: the standalone HTML report, light, 1440x900 at device scale 2.
// usage: node shots.mjs <chrome-headless-shell> <dir with lock.html io.html cc.html wl.html> <out dir>
//   (mtkprof html of testdata/sets/lock_episodes_big, io_waits.trc, cursor_cache.trc, testdata/sets/workload), then
//   Pillow or cwebp: 2000 px wide, quality 82 (site/README.md).
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
const { chromium } = await import(pathToFileURL(process.env.VERIFY_MTKPROF_PW).href) // a .../node_modules/playwright/index.mjs
const [exe, C, out] = process.argv.slice(2)
fs.mkdirSync(out, { recursive: true })
const b = await chromium.launch({ headless: true, executablePath: exe })
const shot = async (name, file, f) => {
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: 'light' })
  const p = await ctx.newPage(); const errs = []; p.on('pageerror', (e) => errs.push(e.message))
  await p.goto(pathToFileURL(`${C}/${file}.html`).href); await p.waitForSelector('nav button, .tabs button')
  const nav = (n) => p.locator(`nav button:has-text("${n}"), .tabs button:has-text("${n}")`).first().click()
  await f(p, nav); await p.mouse.move(700, 880); await p.waitForTimeout(700)
  await p.screenshot({ path: `${out}/${name}.png` }); console.log(name, errs); await ctx.close()
}
await shot('swarm', 'lock', async (p, nav) => {
  await nav('Statements'); await p.fill('input[placeholder^="filter by sql_id"]', 'd9hwy62gq06du'); await p.waitForTimeout(400)
  await p.locator('text=d9hwy62gq06du').first().click(); await p.waitForTimeout(500)
  await p.locator('button:has-text("Swarm")').first().click(); await p.waitForTimeout(2000)
  const box = await p.locator('.swm-plot').boundingBox(); await p.mouse.click(box.x + box.width * 0.735, box.y + box.height * 0.445); await p.waitForTimeout(800)
  await p.evaluate(() => document.querySelector('.swm')?.closest('section')?.scrollIntoView({ block: 'start' }))
})
await shot('lock-queues', 'lock', async (p, nav) => {
  await nav('Timeline'); await p.locator('button:has-text("by lock")').click(); await p.waitForTimeout(1500)
  await p.locator('.lq-tbl tr', { hasText: 'TX 9.1.26468' }).first().locator('.lq-toggle').click(); await p.waitForTimeout(1000)
  await p.evaluate(() => document.querySelector('.lq-legend')?.scrollIntoView({ block: 'start' }))
})
await shot('client-gaps', 'io', async (p, nav) => { await nav('Sessions'); await p.waitForTimeout(1500); await p.evaluate(() => document.querySelector('.section.cg')?.scrollIntoView({ block: 'start' })) })
await shot('cursor-ledger', 'cc', async (p, nav) => {
  await nav('Timeline'); await p.locator('button:has-text("by cursor")').click(); await p.waitForTimeout(1500)
  await p.locator('[data-lane="2"][data-mark]').first().locator('.lg-hit').click({ force: true }); await p.waitForTimeout(600)
})
await shot('object-map', 'wl', async (p, nav) => {
  await nav('Statements'); await p.locator('button:has-text("Objects")').click(); await p.waitForTimeout(1800)
  await p.locator('.om-graph [aria-label^="MTK_ORDERS,"]').click(); await p.waitForTimeout(700)
})
await b.close()
