// Recording harness: a Playwright page with a visible cursor and a caption bar, recorded to webm.
// usage: import { studio } from './rec.mjs'; const s = await studio({ url, out, size }); await s.caption('…'); await s.click('css'); await s.done()
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const PW = [process.env.VERIFY_MTKPROF_PW, `${process.env.HOME}/.claude/skills/deck-to-pptx/node_modules/playwright/index.mjs`, `${process.env.HOME}/github/awr-capacity-forecast/app/node_modules/playwright/index.mjs`].find((p) => p && fs.existsSync(p))
const { chromium } = await import(pathToFileURL(PW).href)

async function launch() {
  try { return await chromium.launch({ headless: true }) } catch (e) {
    for (const cache of [path.join(process.env.HOME, 'Library/Caches/ms-playwright'), path.join(process.env.HOME, '.cache/ms-playwright')]) {
      const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => d.startsWith('chromium_headless_shell-')).sort((x, y) => Number(y.split('-')[1]) - Number(x.split('-')[1])) : []
      for (const d of dirs) for (const sub of ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell-linux64']) {
        const exe = path.join(cache, d, sub, 'chrome-headless-shell')
        if (fs.existsSync(exe)) return chromium.launch({ headless: true, executablePath: exe })
      }
    }
    throw e
  }
}

const overlay = () => {
  const mk = () => {
    if (document.getElementById('__cur')) return
    const c = document.createElement('div'); c.id = '__cur'
    c.style.cssText = 'position:fixed;z-index:2147483647;left:0;top:0;width:22px;height:22px;margin:-3px 0 0 -3px;pointer-events:none;transition:transform .08s linear;' +
      'background:no-repeat url("data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 22 22"><path d="M3 2l14 8-6.2 1.6L8 18z" fill="#111" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>') + '")'
    const r = document.createElement('div'); r.id = '__ring'
    r.style.cssText = 'position:fixed;z-index:2147483646;left:0;top:0;width:36px;height:36px;margin:-18px 0 0 -18px;border-radius:50%;pointer-events:none;border:3px solid #f5a524;opacity:0;transition:opacity .25s, scale .25s'
    const cap = document.createElement('div'); cap.id = '__cap'
    cap.style.cssText = 'position:fixed;z-index:2147483645;left:50%;bottom:26px;transform:translateX(-50%);max-width:1100px;padding:12px 22px;border-radius:10px;pointer-events:none;' +
      'font:600 19px/1.35 -apple-system,"Segoe UI",Inter,Roboto,sans-serif;color:#fff;background:rgba(17,20,28,.9);box-shadow:0 6px 24px rgba(0,0,0,.35);opacity:0;transition:opacity .3s;text-align:center'
    document.documentElement.append(c, r, cap)
    addEventListener('mousemove', (e) => { c.style.transform = `translate(${e.clientX}px,${e.clientY}px)`; r.style.left = e.clientX + 'px'; r.style.top = e.clientY + 'px' }, true)
    addEventListener('mousedown', () => { r.style.opacity = '1'; r.style.scale = '1' ; setTimeout(() => { r.style.opacity = '0'; r.style.scale = '1.6' }, 220); setTimeout(() => { r.style.scale = '1' }, 600) }, true)
    window.__caption = (t) => { cap.textContent = t; cap.style.opacity = t ? '1' : '0' }
  }
  if (document.documentElement) mk(); else addEventListener('DOMContentLoaded', mk)
  new MutationObserver(mk).observe(document, { childList: true, subtree: false })
}

export async function studio({ url, out, size = { width: 1440, height: 900 }, theme = 'light', storage }) {
  const browser = await launch()
  const dir = path.dirname(out)
  fs.mkdirSync(dir, { recursive: true })
  const ctx = await browser.newContext({ viewport: size, colorScheme: theme, recordVideo: { dir, size }, deviceScaleFactor: 1 })
  await ctx.addInitScript(overlay)
  if (storage) await ctx.addInitScript((kv) => { for (const [k, v] of Object.entries(kv)) localStorage.setItem(k, v) }, storage)
  const page = await ctx.newPage()
  const errors = []
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
  await page.goto(url)
  let pos = { x: size.width / 2, y: size.height / 2 }
  const s = {
    page, errors,
    wait: (ms) => page.waitForTimeout(ms),
    async caption(t, ms = 0) { await page.evaluate((x) => window.__caption && window.__caption(x), t); if (ms) await page.waitForTimeout(ms) },
    async moveTo(x, y, ms = 500) { const steps = Math.max(8, Math.round(ms / 16)); await page.mouse.move(x, y, { steps }); pos = { x, y } },
    async point(sel, o = {}) {   // move the cursor onto an element (its centre, or dx/dy fractions of its box)
      const loc = typeof sel === 'string' ? page.locator(sel).first() : sel
      await loc.scrollIntoViewIfNeeded().catch(() => {})
      const b = await loc.boundingBox(); if (!b) throw new Error('no box for ' + sel)
      const x = b.x + b.width * (o.fx ?? 0.5), y = b.y + b.height * (o.fy ?? 0.5)
      await s.moveTo(x, y, o.ms ?? 500); return { x, y, b }
    },
    async click(sel, o = {}) { await s.point(sel, o); await page.waitForTimeout(120); await page.mouse.down(); await page.mouse.up(); await page.waitForTimeout(o.after ?? 700) },
    async drag(from, to, ms = 900) { await s.moveTo(from.x, from.y, 400); await page.mouse.down(); await s.moveTo(to.x, to.y, ms); await page.mouse.up(); await page.waitForTimeout(600) },
    async shot(f) { await page.screenshot({ path: f }) },
    async done() {
      await page.evaluate(() => window.__caption && window.__caption(''))
      const v = page.video(); await ctx.close(); const p = await v.path(); fs.renameSync(p, out); await browser.close()
      return { out, errors }
    },
  }
  return s
}
