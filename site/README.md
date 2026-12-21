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

All of them show the **released** version (v0.11.1 now), not `main`: build the CLI
from the release's tag (`git archive <tag>`).

Retake them when the UI changes visibly. The homepage sample uses the
released `mtkprof serve -spill testdata/traces/19c/io_waits.trc` in Chromium
at 1280 CSS pixels wide, device scale 1.5, in each system color scheme.
Capture the Overview statement lanes (including waits and CPU) and response
profile at 1460 CSS pixels high. For the trace panes, use a 690 px height,
open Trace, go to line 6888 in Formatted and switch to Raw for the same
selection. Encode the relevant panes with `cwebp -sharp_yuv -q 92`.
Keep the text report in step with `mtkprof report testdata/traces/19c/io_waits.trc`.

The site follows the system color scheme with the light and dark palettes
from `desktop/src/console.css`. Green marks actions and selected views.
Wait classes use the desktop chart colors.

## Content

The site describes the latest release, which is what the download buttons give.
What `main` has beyond it stands under *In the next release* (`#next` on both
pages); at a release, move those items into the text, and update the fallback
version and sizes in `index.html` and `download.js` and the screenshots.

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
