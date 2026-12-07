#!/usr/bin/env node
// Vendors the plan visualizer (davidbudac/ora-explain-plan-viz, same owner) into the mtkprof binary:
// its single-file build (`npm run build:single` there, dist-single/index.html) becomes
// internal/planviz/viz.html.gz, which `serve` and `engine` serve at /planviz/ (docs/DESIGN.md § Plans).
//
//   node scripts/sync-planviz.mjs [--no-build] [checkout]
//
// The checkout is the argument, else $ORA_PLAN_VIZ, ../ora-explain-plan-viz next to this repository,
// or ~/github/ora-explain-plan-viz. It builds there first (only the git-ignored dist-single changes)
// unless --no-build. Then it checks the page loads nothing from the network by default (no analytics,
// no service worker, no external script), drops the Google Fonts links the build still carries (the
// page falls back to system fonts; the CSP of internal/planviz blocks them anyway), and writes the gzip
// file and SOURCE (commit, sizes). Commit both; then `go test ./internal/planviz`.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

const here = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const build = !args.includes('--no-build')
const given = args.find((a) => !a.startsWith('--'))
const candidates = [given, process.env.ORA_PLAN_VIZ, path.join(here, '..', 'ora-explain-plan-viz'), path.join(os.homedir(), 'github', 'ora-explain-plan-viz')]
const repo = candidates.find((c) => c && fs.existsSync(path.join(c, 'package.json')) && fs.existsSync(path.join(c, 'vite.config.ts')))
if (!repo) {
  console.error('no ora-explain-plan-viz checkout found (pass it, or set ORA_PLAN_VIZ)')
  process.exit(1)
}
const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim()
if (build) execFileSync('npm', ['run', 'build:single'], { cwd: repo, stdio: 'inherit' })
const file = path.join(repo, 'dist-single', 'index.html')
let html = fs.readFileSync(file, 'utf8')

// network by default: none. Analytics and the service worker are hosted-build only; a single-file build
// that has either (or loads a script from elsewhere) is refused.
const refuse = [
  [/data-goatcounter|gc\.zgo\.at\/count/i, 'page-view counting (APP_ANALYTICS)'],
  [/serviceWorker\s*\.\s*register\s*\(/, 'a service worker registration'],
  [/<script\b[^>]*\bsrc\s*=/i, 'an external script'],
]
for (const [re, what] of refuse) {
  if (re.test(html)) {
    console.error(`${file} has ${what}: build it with \`npm run build:single\` (mode single)`)
    process.exit(1)
  }
}
// Google Fonts: the build links them (index.html, src/index.css); dropped here, so the page makes no request
const before = html.length
html = html
  .replace(/\s*<link\b[^>]*\bhref="https:\/\/fonts\.(?:googleapis|gstatic)\.com[^"]*"[^>]*>/g, '')
  .replace(/@import\s*(?:url\(\s*)?(["'])https:\/\/fonts\.googleapis\.com\/[^"']*\1\s*\)?\s*;?/g, '')
const dropped = before !== html.length
// a link or an @import is short: more would mean the pattern ate into the CSS
if (before - html.length > 2000 || /fonts\.(?:googleapis|gstatic)\.com/.test(html.replace(/>[^<]*</g, '><'))) {
  console.error(`${file}: dropping the Google Fonts links went wrong (${before - html.length} bytes removed); check the patterns in ${path.basename(fileURLToPath(import.meta.url))}`)
  process.exit(1)
}
const left = [...new Set(html.match(/(?:<link\b[^>]*\bhref|@import\s*(?:url\()?)\s*=?\s*["']?https?:\/\/[^"')\s]+/gi) ?? [])]
if (left.length) {
  console.error(`${file} still loads from the network:\n  ${left.join('\n  ')}`)
  process.exit(1)
}

const out = path.join(here, 'internal', 'planviz')
const gz = zlib.gzipSync(Buffer.from(html, 'utf8'), { level: 9 })
fs.writeFileSync(path.join(out, 'viz.html.gz'), gz)
const sha = git('rev-parse', 'HEAD')
const dirty = git('status', '--porcelain', '--untracked-files=no') !== ''
const source = [
  `repository: https://github.com/davidbudac/ora-explain-plan-viz`,
  `commit: ${sha}${dirty ? ' (+ uncommitted changes)' : ''}`,
  `committed: ${git('log', '-1', '--format=%cI')}`,
  `version: ${JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version}`,
  `build: npm run build:single (dist-single/index.html)${dropped ? ', Google Fonts links dropped by scripts/sync-planviz.mjs' : ''}`,
  `html: ${Buffer.byteLength(html)} bytes, sha256 ${createHash('sha256').update(html).digest('hex')}`,
  `gzip: ${gz.length} bytes`,
  '',
].join('\n')
fs.writeFileSync(path.join(out, 'SOURCE'), source)
process.stdout.write(`synced the plan visualizer @ ${sha.slice(0, 12)}${dirty ? ' (dirty)' : ''}: ${Buffer.byteLength(html)} bytes, ${gz.length} gzip\n`)
