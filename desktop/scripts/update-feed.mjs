#!/usr/bin/env node
// The update feed: latest.json of each GitHub release, signed downloads per platform. Two readers:
// - the Electron app (electron/updates.ts): it finds the newest release through GitHub's API, reads
//   that release's latest.json, takes its platform's entry, verifies the download's minisign
//   signature against the key built into it (electron/updatesig.ts) and that the signature names
//   the file and the version, then installs it in place (DESIGN § Desktop app, Updates).
// - Tauri-era installs (v0.6.0 and older): their updater reads latest.json of the newest release
//   (tauri.conf.json plugins.updater on the tauri-final tag), takes `<os>-<arch>-<bundle>`, else
//   `<os>-<arch>`, and checks the same signature (requireSignedVersion).
// The artifacts, signed with the one updater key:
//   macOS    mtkprof_<v>_<aarch64|x64>.app.tar.gz (scripts/ci-local.sh): the .app bundle is swapped
//            and relaunched
//   Linux    the AppImage (the running AppImage is replaced) and the .deb (pkexec dpkg -i; the
//            package is `mtkprof` in both shells, so dpkg upgrades it)
//   Windows  the NSIS installer: for the Electron app under windows-x86_64-electron (run silently,
//            it starts the app again), for Tauri installs under windows-x86_64[-nsis] (it removes
//            the Tauri install first, build/installer.nsh). Only with --with-windows until an
//            update is tried on Windows
// Signs each artifact in <out dir> (writes <file>.sig; scripts/minisign.mjs, the signatures the
// Tauri CLI made) and prints latest.json.
// The key (the one updater key, desktop/README.md § Updates): MTKPROF_UPDATER_KEY (the key or a
// path), else ~/.config/mtkprof/updater.key; MTKPROF_UPDATER_KEY_PASSWORD if it has one.
// usage: node scripts/update-feed.mjs <vX.Y.Z> <out dir> [--with-windows] > latest.json
// Testing (desktop/README.md § Updates): --partial signs what is there, --base <url> points the
// manifest at another server (a local one, with MTKPROF_UPDATE_FEED or an old app built with that endpoint).
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { loadSecretKey, signUpdate } from './minisign.mjs'

const UPDATER_KEY = join(homedir(), '.config', 'mtkprof', 'updater.key')

const args = process.argv.slice(2)
const withWindows = args.includes('--with-windows')
const partial = args.includes('--partial')
const baseAt = args.indexOf('--base')
const baseArg = baseAt >= 0 ? args.splice(baseAt, 2)[1] : null
const [tag, dir] = args.filter((a) => !a.startsWith('--'))
if (!tag || !dir || !/^v\d+\.\d+\.\d+$/.test(tag)) {
  console.error('usage: update-feed.mjs <vX.Y.Z> <out dir> [--with-windows] > latest.json')
  process.exit(2)
}
const version = tag.slice(1)

const keyRef = process.env.MTKPROF_UPDATER_KEY || (existsSync(UPDATER_KEY) ? UPDATER_KEY : '')
if (!keyRef) {
  console.error(`update-feed: no updater key (MTKPROF_UPDATER_KEY or ${UPDATER_KEY}; before 2026-12-08 it was ~/.tauri/mtkprof-updater.key): no app could update`)
  process.exit(1)
}
let secret
try {
  secret = loadSecretKey(existsSync(keyRef) ? readFileSync(keyRef, 'utf8') : keyRef, process.env.MTKPROF_UPDATER_KEY_PASSWORD ?? '')
} catch (e) {
  console.error(`update-feed: the updater key: ${e.message}`)
  process.exit(1)
}

/** [the artifact's name in <out dir>, the manifest keys it answers, required] */
const artifacts = [
  [`mtkprof_${version}_aarch64.app.tar.gz`, ['darwin-aarch64-app', 'darwin-aarch64'], true],
  [`mtkprof_${version}_x64.app.tar.gz`, ['darwin-x86_64-app', 'darwin-x86_64'], true],
  [`mtkprof_${version}_amd64.AppImage`, ['linux-x86_64-appimage', 'linux-x86_64'], false],
  [`mtkprof_${version}_amd64.deb`, ['linux-x86_64-deb'], true],
]
if (withWindows) artifacts.push([`mtkprof_${version}_x64-setup.exe`, ['windows-x86_64-electron', 'windows-x86_64-nsis', 'windows-x86_64'], true])

const files = new Set(readdirSync(dir))
const base = baseArg ?? `https://github.com/davidbudac/modern-tkprof/releases/download/${tag}`
const platforms = {}
for (const [name, keys, required] of artifacts) {
  if (!files.has(name)) {
    if (required && !partial) {
      console.error(`update-feed: ${name} is not in ${dir}`)
      process.exit(1)
    }
    continue
  }
  const signature = signUpdate(secret, readFileSync(join(dir, name)), { file: name, version })
  writeFileSync(join(dir, `${name}.sig`), signature)
  for (const k of keys) platforms[k] = { signature, url: `${base}/${encodeURIComponent(name)}` }
}

const manifest = {
  version,
  notes: `https://github.com/davidbudac/modern-tkprof/releases/tag/${tag}`,
  pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  platforms,
}
process.stdout.write(JSON.stringify(manifest, null, 2) + '\n')
