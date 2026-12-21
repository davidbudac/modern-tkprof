// Records the session lanes and the stall strip in the real app (mtkprof serve) and writes a captioned MP4.
// node record.mjs <hot url> <control url> <truth_hot.json> <hot.json> <work dir> <out.mp4>   (truth.py writes the truth file)
import { chromium } from '/Users/davidbudac/.claude/skills/deck-to-pptx/node_modules/playwright/index.mjs'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
const run = promisify(execFile)
const [hotUrl, ctlUrl, truthFile, docFile, work, out] = process.argv.slice(2)
const exe = process.env.HOME + '/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell'
const W = 1440, H = 720, BAR = 120 // the app: 1440x720 shown at 1920x960; the caption bar under it
const truth = JSON.parse(readFileSync(truthFile, 'utf8')), axis = JSON.parse(readFileSync(docFile, 'utf8')).span
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const browser = await chromium.launch({ executablePath: exe })

async function clip(name, url, script) {
  const dir = `${work}/${name}`; rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 2 })
  const p = await ctx.newPage()
  const errors = []
  p.on('pageerror', (e) => errors.push(String(e)))
  p.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('404')) errors.push(m.text()) })
  await p.goto(url)
  await p.waitForSelector('[title="Timeline"], [title^="Timeline ("]')
  await p.evaluate(() => { // headless has no pointer: draw one, with a ring while the button is down
    const c = document.createElement('div')
    c.style.cssText = 'position:fixed;left:0;top:0;z-index:99999;pointer-events:none;width:22px;height:22px'
    c.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><circle cx="4" cy="3" r="0" fill="#e11d8f55"/><path d="M4 3v14l3.6-3.4 2.4 5.4 2.6-1.1-2.4-5.3h5z" fill="#111" stroke="#fff" stroke-width="1.3"/></svg>'
    c.firstChild.style.overflow = 'visible'
    document.body.append(c)
    addEventListener('pointermove', (e) => { c.style.transform = `translate(${e.clientX - 4}px,${e.clientY - 3}px)` }, true)
    addEventListener('pointerdown', () => c.querySelector('circle').setAttribute('r', 13), true)
    addEventListener('pointerup', () => setTimeout(() => c.querySelector('circle').setAttribute('r', 0), 180), true)
  })
  let at = [W * 0.6, H * 0.6]
  const move = async (x, y, ms = 650) => {
    const [x0, y0] = at, n = Math.max(1, Math.round(ms / 25))
    for (let i = 1; i <= n; i++) { const t = i / n, e = t * t * (3 - 2 * t); await p.mouse.move(x0 + (x - x0) * e, y0 + (y - y0) * e); await sleep(16) }
    at = [x, y]
  }
  const click = async (sel) => { const b = await p.locator(sel).first().boundingBox(); await move(b.x + b.width / 2, b.y + b.height / 2); await sleep(150); await p.mouse.down(); await sleep(90); await p.mouse.up() }
  const scroll = async (dy) => { for (let i = 0; i < 20; i++) { await p.mouse.wheel(0, dy / 20); await sleep(20) } await sleep(200) }
  await p.mouse.move(...at)
  const cdp = await ctx.newCDPSession(p), frames = [], marks = []
  cdp.on('Page.screencastFrame', async (f) => {
    const file = `${dir}/${String(frames.length).padStart(5, '0')}.jpg`
    frames.push({ file, t: f.metadata.timestamp }); writeFileSync(file, Buffer.from(f.data, 'base64'))
    await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {})
  })
  const say = (text, sub = '') => marks.push({ t: Date.now() / 1000, text, sub })
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: W * 2, maxHeight: H * 2 })
  await sleep(300)
  await script({ p, move, click, scroll, say })
  const end = Date.now() / 1000
  await cdp.send('Page.stopScreencast'); await sleep(100)
  await ctx.close()
  if (errors.length) throw new Error(`${name}: ${errors.join('; ')}`)
  const t0 = marks[0].t
  let list = ''
  frames.forEach((f, i) => { const a = Math.max(f.t, t0), b = Math.max(a, i + 1 < frames.length ? frames[i + 1].t : end); if (b > a) list += `file '${f.file}'\nduration ${(b - a).toFixed(4)}\n` })
  list += `file '${frames.at(-1).file}'\n`
  writeFileSync(`${dir}/list.txt`, list)
  console.log(name, frames.length, 'frames', (end - t0).toFixed(1), 's')
  return { dir, len: end - t0, marks: marks.map((m) => ({ ...m, t: m.t - t0 })) }
}

const openLanes = async ({ p, click, scroll, move }) => {
  await click('button:has-text("by session")')
  await p.waitForSelector('.stall-strip'); await sleep(700)
  await move(500, 420, 400); await scroll(230)
}
const css = `body{margin:0;font-family:"IBM Plex Sans",-apple-system,sans-serif}`
const shot = async (html, w, h, file) => { const p = await browser.newPage({ viewport: { width: w, height: h } }); await p.setContent(`<style>${css}</style>${html}`); await p.screenshot({ path: file }); await p.close() }
const enc = ['-r', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p', '-an']
async function renderClip(c) {
  const inputs = [], n = c.marks.length
  let g = `[0:v]scale=1920:960:flags=lanczos,pad=1920:1080:0:0:color=0x14171f,fps=30[v0]`
  await Promise.all(c.marks.map((m, i) => shot(`<div style="height:${BAR}px;box-sizing:border-box;background:#14171f;color:#fff;display:flex;flex-direction:column;justify-content:center;padding:0 48px"><div style="font-size:34px;font-weight:600">${m.text}</div>${m.sub ? `<div style="font-size:23px;color:#b8c0d0;margin-top:5px">${m.sub}</div>` : ''}</div>`, 1920, BAR, `${c.dir}/cap${i}.png`)))
  c.marks.forEach((m, i) => { inputs.push('-i', `${c.dir}/cap${i}.png`); g += `;[v${i}][${i + 1}:v]overlay=0:960:enable='gte(t,${m.t.toFixed(3)})'[v${i + 1}]` })
  await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', `${c.dir}/list.txt`, ...inputs, '-filter_complex', g, '-map', `[v${n}]`, '-t', c.len.toFixed(2), ...enc, `${c.dir}/clip.mp4`])
  return `${c.dir}/clip.mp4`
}
async function card(name, secs, html) {
  const f = `${work}/${name}`
  await shot(`<div style="width:1920px;height:1080px;box-sizing:border-box;background:#14171f;color:#fff;padding:0 170px;display:flex;flex-direction:column;justify-content:center">${html}</div>`, 1920, 1080, f + '.png')
  await run('ffmpeg', ['-y', '-v', 'error', '-loop', '1', '-t', String(secs), '-i', f + '.png', ...enc, f + '.mp4'])
  return f + '.mp4'
}
const h1 = (t) => `<div style="font-size:62px;font-weight:650;margin-bottom:34px">${t}</div>`
const li = (t) => `<div style="font-size:34px;line-height:1.4;color:#d5dae5;margin:10px 0">${t}</div>`

const hot = clip('hot', hotUrl, async (k) => {
  const { p, click, move, say, scroll } = k
  say('11 trace files opened as one set', 'mtkprof, the real app: one lock holder and ten workers')
  await sleep(1800)
  await click('[title="Timeline"], [title^="Timeline ("]'); await sleep(900)
  await openLanes(k)
  say('One lane per session, all on the same clock', 'Purple: waiting for the row lock. Grey: idle. The first lane is the holder, which never waits for its own lock')
  await move(700, 250, 900); await sleep(4200)
  const plot = await p.locator('.lanes-plot').boundingBox(), strip = await p.locator('.stall-strip').boundingBox()
  say('The strip counts the sessions stalled at the same moment', 'Dashed line: 3 sessions. It counts every kind of stall, not only locks')
  await move(strip.x + 40, strip.y + 20, 700); await move(strip.x + strip.width * 0.97, strip.y + 20, 2600); await sleep(1400)
  await p.evaluate(({ eps, first, span }) => { // the annotation: from the raw trace, not from the app
    const plot = document.querySelector('.lanes-plot')
    for (const e of eps) {
      const d = document.createElement('div'); d.className = 'video-mark'
      d.style.cssText = `position:absolute;top:20px;bottom:0;left:${(100 * (e.a - first)) / span}%;width:${Math.max(0.12, (100 * (e.b - e.a)) / span)}%;background:#e11d8f;opacity:.32;pointer-events:none`
      plot.append(d)
    }
  }, { eps: truth.eps, first: axis.firstTim, span: axis.lastTim - axis.firstTim })
  say('Pink, added by this video: when the lock was really held', 'All 24 holds, UPDATE to COMMIT, read straight from the holder’s raw trace file')
  await sleep(5000)
  say('15 holds had 3 or more workers waiting. The strip reaches the line in all 15', 'The other 9 held up two workers or fewer')
  await sleep(5000)
  await p.evaluate(() => document.querySelectorAll('.video-mark').forEach((d) => d.remove()))
  const ep = truth.eps.reduce((a, b) => (b.ms > a.ms ? b : a))
  const X = (tim) => plot.x + (plot.width * (tim - axis.firstTim)) / (axis.lastTim - axis.firstTim)
  say('Drag over the longest hold to zoom in', 'The lock was held for 1.2 s')
  await move(X(ep.a - 5e5), plot.y + 160, 700); await sleep(200); await p.mouse.down(); await move(X(ep.b + 5e5), plot.y + 170, 1100); await sleep(400); await p.mouse.up()
  await sleep(1300); await move(plot.x + plot.width - 20, plot.y + 5, 500)
  say('Nine workers queue up one by one. The COMMIT frees them all', 'In the raw traces, all nine waits end within 1.2 ms after the COMMIT. The strip climbs with the queue')
  await sleep(6500)
})
const ctl = clip('ctl', ctlUrl, async (k) => {
  const { p, move, say } = k
  await p.click('[title="Timeline"], [title^="Timeline ("]'); await sleep(500)
  await openLanes(k)
  say('The control: same schedule, but every session updates its own row', 'No session waits for a lock, so there is no purple')
  await move(700, 250, 700); await sleep(4000)
  const strip = await p.locator('.stall-strip').boundingBox()
  say('The strip is at 3 or more for only 0.03 s, against 6.0 s with the lock', 'The strip scales to its own peak: 4 sessions here, 11 before, so these bumps look taller than they are')
  await move(strip.x + strip.width * 0.85, strip.y + 20, 900); await sleep(5600)
})
const [h, c, a, z] = await Promise.all([hot, ctl,
  card('title', 6, h1('Session lanes and the stall strip') + li('A test with a known answer, run on a real Oracle 19c database.') + li('One session locks a row 24 times on a fixed schedule. Ten others keep asking for it.') + li('Does the Timeline show when they got stuck together?')),
  card('end', 8, h1('Result') + li('With the lock: all 15 holds with 3 or more waiting workers reach the line.') + li('Control without lock waits: at the line for 0.03 s in 75 s.') + li('The strip is a count. It does not name a cause and does not judge whether it was chance.') + li('The automatic “sessions stalled together” finding failed its test and is not in the app.'))])
const parts = await Promise.all([renderClip(h), renderClip(c)])
await browser.close()
writeFileSync(`${work}/all.txt`, [a, ...parts, z].map((f) => `file '${f}'`).join('\n'))
await run('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', `${work}/all.txt`, '-c', 'copy', '-movflags', '+faststart', out])
let t = 6; for (const [n, q] of [['hot', h], ['ctl', c]]) { for (const m of q.marks) console.log(n, (t + m.t).toFixed(1), m.text); t += q.len }
