# Website

Static site for mtkprof and the desktop app: `index.html` (landing page) and
`docs.html` (documentation), one stylesheet, no build step. Fonts are the
product UI's IBM Plex files; the logo is the desktop app's mark (inlined in
`style.css` as a mask, so it follows the text color).

Preview:

```
python3 -m http.server 8811 -d site     # http://127.0.0.1:8811/
```

Opening the files directly (`file://`) also works.

## Screenshots

`img/*.webp` are real screenshots, not mockups:

- the standalone UI: `mtkprof html testdata/traces/19c/io_waits.trc` and
  `mtkprof html testdata/sets/workload`, captured with headless Chromium at
  1440×900, device scale 2, then `cwebp -q 82 -resize 2000 0`;
- `desktop-dark.webp`: the released app's own screenshot of its window, in dark
  mode and in a profile of its own (`MTKPROF_SMOKE=1 MTKPROF_PROFILE=<empty dir>
  MTKPROF_SMOKE_OPEN=<io_waits.trc> MTKPROF_SMOKE_SHOTS=<dir>
  /Applications/mtkprof.app/Contents/MacOS/mtkprof`, then quit it), converted the
  same way. Without `MTKPROF_PROFILE` it would show your own tabs.

All of them show the **released** version, not `main`: build the CLI from the
release's tag (`git archive <tag>`). `desktop-dark.webp` is v0.12.0; the
four older ones were taken with v0.11.1 and look the same since. The five of
v0.13.0 (`swarm`, `client-gaps`, `lock-queues`, `cursor-ledger`, `object-map`)
are `mtkprof html` of `testdata/sets/lock_episodes_big`, `io_waits.trc`,
`cursor_cache.trc` and `testdata/sets/workload`, taken on Linux and converted
with Pillow (`quality=82`, 2000 px wide) where `cwebp` is missing. With the system in
light mode, `{"theme":"graphite"}` in `<profile>/data/settings.json` gives the
dark look.

Retake them when the UI changes visibly.

## Video

`video/five-views-0.13.mp4` (3 min, 1440×900, H.264, 4.9 MB) is the tour of the
five views of v0.13.0 in the desktop app's frontend (dev browser mode of the
`verify-mtkprof` skill, engine built as v0.13.0), recorded with Playwright
(`scripts/site-tour/tour.mjs`: it moves a drawn cursor and writes the captions; its
header has the commands) and encoded with GStreamer (`x264enc pass=quant quantizer=30`,
15 fps). `scripts/site-tour/shots.mjs` takes the five screenshots. `img/five-views-poster.webp`
is a frame of it. A video belongs to its release: replace it, do not add one per
version.

## Interactive sample

The homepage runs offline. It includes 12 statement lanes from the bundled
Oracle 19c example, the first 24 lines from each cursor opening and the
longest call and wait per statement. Skipped ranges are marked. The timeline
joins calls less than 1/1200 of the trace apart and bins waits by overlap.
Elapsed time is the statement total, including recursive work.

Regenerate from the repo root with the release CLI and workspace dependencies:

```sh
pnpm --dir desktop exec esbuild ../scripts/site-sample.mjs --bundle --platform=node --outfile=/tmp/site-sample.cjs
mtkprof json testdata/traces/19c/io_waits.trc | node /tmp/site-sample.cjs
```

The generator imports the viewer's line formatter. Only use the bundled
fixture. The sample includes raw lines and bind data. Keep the text report
in step with `mtkprof report testdata/traces/19c/io_waits.trc`.

The site follows the system color scheme with the light and dark palettes
from `desktop/src/console.css`. Green marks actions and selected views.
Wait classes use the desktop chart colors.

## Content

The site describes the latest release, which is what the download buttons give.
What `main` has beyond it goes under *In the next release*: a section `#next` on
both pages, linked from the home page's tour links and the docs' contents, and
left out while `main` has nothing beyond the release. At a release, move those
items into the text, remove the sections and their links, and update the
version: the fallback version, links and sizes in `index.html` and
`download.js`, the text report's header line, the docs' "as of" and its
`MTKPROF_VERSION` example, and the screenshots.

The docs page is a condensed user guide. Its sources of truth are
`README.md`, `docs/MCP.md`, `docs/DESKTOP.md`, `docs/REMOTE.md`, `docs/REF-BUNDLE.md` and
`desktop/README.md` (building the app);
when a command, flag or behaviour changes there, update `docs.html` too.

## Publishing

Live at https://davidbudac.github.io/modern-tkprof/, served by GitHub Pages
from the `gh-pages` branch, which is the history of `site/` (no GitHub
Actions). After committing a change to `site/`:

```
scripts/publish-site.sh            # git subtree split of site/ -> push gh-pages
scripts/publish-site.sh --dry-run  # show what would be published
```

`.nojekyll` makes Pages serve the files as they are.
