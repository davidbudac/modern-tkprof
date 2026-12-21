// Bundle with esbuild so the website uses the viewer's actual line descriptions.
// See site/README.md. Only the checked-in 19c fixture belongs in this demo.
import { readFileSync, writeFileSync } from 'node:fs'
import { describeLine } from '../web/src/lib/data/readable'
import { fmtDur } from '../web/src/lib/data/format'
import { roleOfClass, roleLabel } from '../web/src/lib/components/colors'

const report = JSON.parse(readFileSync(0, 'utf8'))
const trace = readFileSync('testdata/traces/19c/io_waits.trc', 'utf8').split(/\r?\n/)
if (report.diag.lines !== trace.length - 1 || report.statements[21]?.sqlId !== '52nzchs09dgn1') {
  throw new Error('Expected the bundled io_waits.trc JSON report')
}
const { firstTim, lastTim, firstWallUs } = report.span
const span = lastTim - firstTim
const { calls, waits } = report.facts
const objects = new Map(report.planLines.filter(p => p.object).map(p => [p.obj, p.object]))
const events = new Map(report.events.map(e => [e.name, { ...e, role: roleOfClass(e.class, e.idle) }]))
const context = { objectName: id => objects.get(id), eventOf: name => events.get(name) }
const indices = (facts, id) => facts.stmt.flatMap((stmt, i) => stmt === id ? [i] : [])
const clock = us => new Date(Math.floor(us / 1000)).toISOString().slice(11, 23) + String(us % 1000).padStart(3, '0')

function rows(start, end) {
  let sql = false, previous
  const result = []
  for (let n = start; n <= end; n++) {
    const raw = trace[n - 1]
    const kind = raw.startsWith('PARSING IN CURSOR') ? 'parsing-in-cursor'
      : raw === 'END OF STMT' ? 'end-of-stmt' : sql ? 'sql-text'
      : raw.startsWith('WAIT ') ? 'wait' : /^(PARSE|EXEC|FETCH|CLOSE) #/.test(raw) ? 'call'
      : raw.startsWith('***') ? 'marker' : raw.startsWith('STAT ') ? 'stat' : 'unknown'
    sql = kind === 'parsing-in-cursor' || kind === 'sql-text'
    const view = describeLine(raw, kind, n, context)
    const tim = Number(raw.match(/\btim=(\d+)/)?.[1])
    const gap = tim - (view.dur || 0) - previous
    if (tim) previous = tim
    const detail = []
    if (view.label === 'EXEC') detail.push('exec ' + calls.execNo[calls.line.indexOf(n)])
    const call = view.call
    if (call?.rows) detail.push(call.rows.n + ' ' + call.rows.unit)
    if (call?.gets) detail.push('query ' + call.gets.query, 'current ' + call.gets.current, 'disk ' + call.gets.disk)
    if (call?.cpu) detail.push('CPU ' + call.cpu.n + ' ' + call.cpu.unit)
    for (const part of view.parts) {
      detail.push(typeof part === 'string' ? part : part.t ?? (part.n + ' ' + part.unit))
    }
    if (view.waited) detail.push(fmtDur(view.waited.us) + ' waiting (' + view.waited.pct + '%)')
    const plan = report.planLines.find(p => p.line === n)
    if (plan) detail.push(plan.op, plan.object, plan.rows + ' rows', fmtDur(plan.timeUs))
    result.push({ n, raw, op: view.label, detail: kind === 'sql-text' ? raw : detail.join(' ').replace(/\s+/g,' ').trim() || raw,
      us: view.dur, role: view.bar?.role, duration: view.dur == null ? '' : fmtDur(view.dur),
      gap: gap >= 50 ? '+' + fmtDur(gap) : '', time: tim ? tim - firstTim : undefined,
      clock: tim ? clock(firstWallUs + tim - firstTim) : '' })
  }
  return result
}

// Same statement order as Overview. Keep short calls visible at screen resolution.
const lanes = [6, 9, 7, 8, 10, 13, 15, 17, 18, 19, 21, 22].map(id => {
  const stmt = report.statements[id]
  const stats = report.stats.statements[id]
  const ci = indices(calls, id), wi = indices(waits, id)
  const blocks = []
  for (const i of ci) {
    const end = calls.tim[i] - firstTim
    const start = end - calls.e[i]
    const last = blocks.at(-1)
    if (last && start >= last[0] && start - last[1] < span / 1200) last[1] = Math.max(last[1], end)
    else blocks.push([start, end])
  }
  const slow = ci.sort((a,b) => calls.e[b] - calls.e[a])[0]
  const wait = wi.sort((a,b) => waits.ela[b] - waits.ela[a])[0]
  const focus = id === 21 ? 6888 : waits.ela[wait] > 1000 ? waits.line[wait] : calls.line[ci.find(i => calls.line[i] < stmt.firstLine + 24)]
  const lines = rows(stmt.firstLine, stmt.firstLine + 23)
  for (const n of [calls.line[slow], waits.line[wait]]) {
    if (n && !lines.some(row => row.n === n)) lines.push(...rows(n,n))
  }
  return { sqlId: stmt.sqlId, sql: stmt.text.trim(), blocks, elapsed: stats.elapsed,
    duration: fmtDur(stats.elapsed), cpu: fmtDur(stats.cpu), executions: stats.executions,
    focus: focus ?? stmt.firstLine, lines: lines.sort((a,b) => a.n - b.n) }
})
// Integrate each wait's overlap with the time bins, not just its end timestamp.
const totals = {}
const bins = Array.from({length: 180}, () => ({}))
const width = span / bins.length
waits.tim.forEach((tim, i) => {
  const end = tim - firstTim, start = end - waits.ela[i]
  const role = events.get(report.events[waits.event[i]].name).role
  totals[role] = (totals[role] || 0) + waits.ela[i]
  for (let j = Math.max(0, Math.floor(start / width)); j < bins.length && j * width < end; j++) {
    const us = Math.min(end, (j+1)*width) - Math.max(start,j*width)
    bins[j][role] = (bins[j][role] || 0) + Math.round(100 * us / width)
  }
})
const waitTotals = Object.fromEntries(Object.entries(totals)
  .sort((a,b) => b[1] - a[1])
  .map(([role, us]) => [role, roleLabel[role] + ' ' + fmtDur(us)]))
writeFileSync('site/trace-data.js', '// Generated by scripts/site-sample.mjs\nconst traceSample = ' + JSON.stringify({span,bins,waitTotals,lanes}) + ';\n')
