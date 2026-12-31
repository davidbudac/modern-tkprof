// The v0.13.0 tour (site/video/five-views-0.13.mp4): the five new views in the desktop app's frontend, recorded.
// Start the app in dev browser mode with the verify-mtkprof skill (launch.sh, engine built as the release), then
//   VERIFY_MTKPROF_ROOT=<its root> node tour.mjs <out dir> [swarm,queue,gaps,ledger,objects]
// writes <out>/tour.webm and a screenshot per step. To MP4 (no ffmpeg needed):
//   gst-launch-1.0 filesrc location=tour.webm ! decodebin ! videoconvert ! videorate ! video/x-raw,framerate=15/1,format=I420 !
//     x264enc pass=quant quantizer=30 speed-preset=veryslow key-int-max=150 tune=stillimage ! video/x-h264,profile=high !
//     h264parse ! mp4mux faststart=true ! filesink location=tour.mp4
import { studio } from './rec.mjs'
import { st, R, view, openPaths } from './lib.mjs'
import fs from 'node:fs'
const out = process.argv[2]
const only = process.argv[3] ? new Set(process.argv[3].split(',')) : null
const want = (k) => !only || only.has(k)
fs.mkdirSync(out, { recursive: true })
const s = await studio({ url: st.URL, out: out + '/tour.webm', theme: process.env.THEME || 'light' })
const p = s.page
const dir = (d) => fs.readdirSync(`${R}/sets/${d}`).filter((f) => f.endsWith('.trc')).map((f) => `${R}/sets/${d}/${f}`)
const cap = (t, ms = 3600) => s.caption(t, ms)
const shot = (n) => s.shot(`${out}/${n}.png`)
const txt = async (sel) => ((await p.locator(sel).first().textContent()) ?? '').replace(/\s+/g, ' ')
const facts = {}
let first = true
const open = async (paths) => { await openPaths(s, paths, first); first = false }

await p.waitForSelector('.open-screen .actions button.primary:not([disabled])')
await cap('mtkprof v0.13.0 — five more views of an Oracle SQL trace', 3000)

if (want('swarm')) {
  await cap('1 · Swarm — a set of 11 session traces that fought over row locks', 1200)
  await open(dir('lock_episodes_big'))
  await view(s, 'Statements')
  await s.click('input[placeholder^="filter by sql_id"]', { after: 200 })
  await p.keyboard.type('d9hwy62gq06du', { delay: 45 })
  await s.wait(500)
  await s.click(p.locator('text=d9hwy62gq06du').first())
  await cap('One UPDATE, 932 executions. The average says 39 ms. Is it always like that?', 3200)
  await s.click('button:has-text("Swarm")', { after: 1800 })
  await s.point('.swm-stats', { fx: 0.3 })
  await cap('Swarm: every execution is a dot at its elapsed time, on a log axis', 3600)
  await s.point('.swm-plot', { fx: 0.12, fy: 0.45 })
  await cap('Most take 43 µs (the median): 810 of 932 are under 100 µs', 3600)
  await s.point('.swm-plot', { fx: 0.735, fy: 0.445 })
  await cap('…but the slowest 5 % hold 79.6 % of the time. Purple = they waited for a row lock', 4000)
  await shot('1-swarm')
  facts.swarm = await txt('.swm-stats')
  await s.click('.swm-plot', { fx: 0.735, fy: 0.445, after: 1200 })
  await cap('Click a dot: that execution, with its binds, Dialogue and Replay', 3200)
  await shot('1-swarm-picked')
  await p.keyboard.press('Escape'); await s.wait(300)
  await s.click('.swm button:has-text("Over time")', { after: 1500 })
  await cap('Over time: the slow ones come in bursts — the lock episodes', 3600)
  await shot('1-swarm-time')
  await s.click('.swm button:has-text("Distribution")', { after: 600 })
}

if (want('queue')) {
  if (first) await open(dir('lock_episodes_big'))
  await cap('2 · Lock queues — Timeline, by lock', 1500)
  await view(s, 'Timeline')
  await s.click('button:has-text("by lock")', { after: 1500 })
  await s.point('.lq-legend, .lane-legend', { fx: 0.4 })
  await cap('A row per locked resource: who queued for it, for how long, and a bar per wait', 4000)
  facts.queue = await txt('.lq-legend, .lane-legend')
  const row = p.locator('.lq-tbl tr', { hasText: 'TX 9.1.26468' }).first()
  await s.click(row.locator('.lq-toggle'), { after: 1500 })
  await p.locator('.lq-detail').first().scrollIntoViewIfNeeded()
  await s.point('.lq-stairs, .lq-detail', { fx: 0.5, fy: 0.4 })
  await cap('TX 9.1.26468: ten sessions queued behind one transaction…', 3400)
  await cap('…and were released in the order they arrived, all within 1.25 ms', 3800)
  await shot('2-queue')
  facts.queueDetail = (await txt('.lq-detail')).slice(0, 400)
  const cands = p.locator('.lq-cands').first()
  if (await cands.count()) { await s.point(cands, { fx: 0.3 }); await cap('The trace never names the holder. Commits of sessions that were not waiting are candidates', 4200) }
  await shot('2-queue-cands')
}

if (want('gaps')) {
  await cap('3 · Client gaps — Sessions', 1500)
  await open([`${R}/traces/19c/io_waits.trc`])
  await view(s, 'Sessions')
  await p.locator('.section.cg').scrollIntoViewIfNeeded()
  await p.evaluate(() => document.querySelector('.section.cg')?.scrollIntoView({ block: 'start', behavior: 'smooth' })); await s.wait(900)
  await s.point('.section.cg header, .section.cg', { fx: 0.2, fy: 0.02 })
  await cap('Every pause between two database calls, by length: what does the client do between calls?', 4200)
  await s.point('.cg-svg', { fx: 0.55, fy: 0.5 })
  await cap('328 gaps in two groups: 128 short ones, and 200 of 1.5 ms after fetches of 500 rows — round trips', 4600)
  facts.gaps = await txt('.section.cg header')
  await shot('3-gaps')
  const idx = await p.evaluate(() => { let best = -1, h = 0; document.querySelectorAll('.cg-svg g[role="button"]').forEach((g, i) => { const x = [...g.querySelectorAll('.cg-seg')].reduce((a, r) => a + r.getBoundingClientRect().height, 0); if (x > h) { h = x; best = i } }); return best })
  if (idx >= 0) {
    await s.click(p.locator('.cg-svg g[role="button"]').nth(idx).locator('.cg-hit'), { after: 1200 })
    await p.locator('.section.cg table').first().scrollIntoViewIfNeeded()
    await cap('Click a bar: its gaps, each with its trace line and the call before it', 3600)
    await shot('3-gaps-bin')
  }
  await open([`${R}/traces/19c/think_time.trc`])
  await view(s, 'Sessions')
  await p.evaluate(() => document.querySelector('.section.cg')?.scrollIntoView({ block: 'start', behavior: 'smooth' })); await s.wait(900)
  await cap('A person at a keyboard: 26 gaps, three of them over a second', 3400)
  const grip = await p.locator('.cg-cut-grip').boundingBox()
  const tick = await p.locator('.cg-svg text', { hasText: /^100 ms$/ }).last().boundingBox()
  await s.point('.cg-cut-grip')
  await cap('The dashed line is the think time that cuts a session into user experiences. Drag it…', 3600)
  await s.drag({ x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 }, { x: tick.x + tick.width / 2, y: grip.y + grip.height / 2 }, 1600)
  await s.wait(800)
  facts.cut = await txt('.cg-flag')
  await cap('…from 1 s to 100 ms: six gaps are now at or above it', 3200)
  await shot('3-gaps-cut')
  await p.evaluate(() => [...document.querySelectorAll('section header h2')].find((h) => /experiences/i.test(h.textContent))?.scrollIntoView({ block: 'start', behavior: 'smooth' })); await s.wait(1000)
  await cap('…and the experiences below are cut again: seven instead of four', 3600)
  await shot('3-gaps-experiences')
}

if (want('ledger')) {
  await cap('4 · Cursor ledger — Timeline, by cursor', 1500)
  await open([`${R}/traces/19c/cursor_cache.trc`])
  await view(s, 'Timeline')
  await s.click('button:has-text("by cursor")', { after: 1500 })
  await s.point('.ledger-legend', { fx: 0.3 })
  await cap('A lane per statement, a mark per cursor life: from its first call to its CLOSE', 4000)
  await cap('The start says how it was parsed: none, soft, or hard (red). The end says what the CLOSE did', 4400)
  facts.ledger = await txt('.ledger-head')
  const lane = p.locator('[data-lane="2"][data-mark]')
  await s.point(lane.nth(3).locator('.lg-hit'))
  await cap('Closed hard twice, then put into the session cursor cache — and found there 17 times', 4400)
  await shot('4-ledger')
  await s.click(lane.first().locator('.lg-hit'), { after: 1000 })
  await cap('Click a life: its parse, executions, close type and trace line', 3400)
  await shot('4-ledger-picked')
  await p.keyboard.press('Escape')
}

if (want('objects')) {
  await cap('5 · Object map — Statements, Objects', 1500)
  await open(dir('workload'))
  await view(s, 'Statements')
  await s.click('button:has-text("Objects")', { after: 1800 })
  await s.point('.om-graph', { fx: 0.5, fy: 0.5 })
  await cap('The tables the plans touch. Disc area = plan time on the table, ring = how it was reached', 4400)
  facts.objects = await txt('.om-cap')
  await shot('5-objects')
  await s.click('.om-graph [aria-label^="MTK_ORDERS,"]', { after: 1200 })
  await cap('MTK_ORDERS: 31 statements, mostly full scans (orange) and DML (purple)', 3800)
  await shot('5-objects-node')
  await s.click('.om-graph [aria-label^="MTK_ORDERS"]:not([aria-label^="MTK_ORDERS,"])', { after: 900 })
  await cap('A line: plans join the two row sources — here by a hash join and a nested loop', 3800); await shot('5-objects-edge')
  await p.locator('.om-tbl').scrollIntoViewIfNeeded()
  const cell = p.locator('.om-tbl button.om-cell').first()
  await s.click(cell, { after: 1000 })
  await cap('The table: one row per object, one column per access path. A cell lists its statements', 4200)
  await shot('5-objects-cell')
  const rf = p.locator('.om-insp button:has-text("Row flow")').first()
  await s.click(rf, { after: 2200 })
  await cap('…and Row flow opens the statement on that plan dump', 3600)
  await shot('5-objects-rowflow')
}
await cap('mtkprof v0.13.0 · in the desktop app, mtkprof serve and the standalone HTML report', 3500)
const r = await s.done()
console.log(JSON.stringify({ ...r, facts }, null, 1))
