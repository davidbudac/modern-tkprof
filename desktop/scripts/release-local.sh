#!/usr/bin/env bash
# Add the desktop installers to a release, from a Mac (no GitHub Actions: CI is local by decision).
# usage: scripts/release-local.sh <tag> [--dry-run] [--check-only] [--no-appimage]
#
# One version for the CLI and the app: the repository's scripts/release-local.sh <tag> creates the
# GitHub release <tag> with the CLI binaries (and runs this script with --check-only first); this
# script then builds the installers and uploads them to that release.
# Refuses unless: the working tree is clean, HEAD is exactly <tag> (annotated or lightweight) and
# the app version in package.json matches the tag. Then runs scripts/ci-local.sh with every leg and
# smoke, uploads everything in out/ (the installers and their SHA256SUMS as SHA256SUMS-desktop) and
# adds the installers' checksums to the release notes. The installed apps find the release through
# GitHub's "latest release" and install from its latest.json (electron/updates.ts), as Tauri-era
# installs (v0.6.0 and older) do: scripts/update-feed.mjs signs the builds with the updater key
# (~/.config/mtkprof/updater.key or MTKPROF_UPDATER_KEY) and writes it; it is uploaded last. The root script
# creates the release as a pre-release, which the apps skip; after latest.json this script makes it the
# latest release (until then an app saw the new version without its latest.json: "HTTP 404", v0.10.3).
# Refuses when the key is missing or the app's Electron major is no longer supported (the newest
# three majors are; a Chromium security fix reaches users only through an Electron upgrade), and
# without the macOS Developer ID: the identity in the keychain and the notarytool profile
# (MTKPROF_NOTARY_PROFILE, default mtkprof-notary); an ad-hoc signed app makes macOS ask for every
# permission again after each update. The DMGs must come out notarized.
# It never creates or pushes the tag or creates the release.
#   --dry-run     everything except the upload (prints the commands and the notes addition)
#   --check-only  only the checks above, no build
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
for d in /usr/local/go/bin "$HOME/.local/go/bin"; do [ -d "$d" ] && PATH=$d:$PATH; done
export PATH

die() { echo "release-local: $*" >&2; exit 1; }

tag= dry=0 check_only=0 ci_args=() want_appimage=1
while [ $# -gt 0 ]; do
  case $1 in
    --dry-run) dry=1 ;;
    --check-only) check_only=1 ;;
    --no-appimage) ci_args+=(--no-appimage); want_appimage=0 ;;
    -h | --help) sed -n '2,/^set -u/p' "$0" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option $1" ;;
    *) [ -z "$tag" ] || die "one tag only"; tag=$1 ;;
  esac
  shift
done
[ -n "$tag" ] || die "usage: scripts/release-local.sh <tag> [--dry-run] [--check-only] [--no-appimage]"
case $tag in v[0-9]*.[0-9]*.[0-9]*) ;; *) die "tag '$tag' is not vX.Y.Z" ;; esac
ver=${tag#v}

# ---- 1. the tag, the tree, the versions ----
git rev-parse -q --verify "refs/tags/$tag" >/dev/null || die "tag $tag does not exist locally; create it on the release commit (this script never tags or pushes)"
[ "$(git rev-parse "$tag^{commit}")" = "$(git rev-parse HEAD)" ] \
  || die "HEAD ($(git rev-parse --short HEAD)) is not $tag ($(git rev-parse --short "$tag^{commit}")): git checkout $tag"
[ -z "$(git status --porcelain)" ] || { git status --short >&2; die "working tree is not clean"; }

v_pkg=$(node -p "require('./package.json').version")
[ "$v_pkg" = "$ver" ] || die "package.json has version '$v_pkg', tag wants $ver"
echo "release-local: $tag = HEAD $(git rev-parse --short HEAD), tree clean, version $ver (package.json)"

# the Electron in the app: one of the three newest majors (electronjs.org/docs/latest/tutorial/electron-timelines)
e_have=$(node -p "require('electron/package.json').version" 2>/dev/null) || die "electron is not installed (pnpm install)"
e_latest=$(npm view electron version 2>/dev/null) || die "cannot ask the npm registry for the newest Electron"
[ $(( ${e_latest%%.*} - ${e_have%%.*} )) -le 2 ] \
  || die "Electron $e_have is out of support (newest $e_latest): upgrade (pnpm up electron@latest), smoke, then release"
echo "release-local: Electron $e_have (newest $e_latest)"

# the updater key: without it no installed app can install this release itself
[ -n "${MTKPROF_UPDATER_KEY:-}" ] || [ -f "$HOME/.config/mtkprof/updater.key" ] \
  || die "no updater key (~/.config/mtkprof/updater.key or MTKPROF_UPDATER_KEY): installed apps could not update to $tag"
# macOS: Developer ID signed and notarized (scripts/ci-local.sh, mac_signing)
mac_id=$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application: .*\)"$/\1/p' | head -1)
[ -n "$mac_id" ] || die "no Developer ID Application identity in the keychain: the macOS app would be ad-hoc signed (desktop/README.md § Signing)"
notary=${MTKPROF_NOTARY_PROFILE:-mtkprof-notary}
xcrun notarytool history --keychain-profile "$notary" >/dev/null 2>&1 \
  || die "the notarytool profile '$notary' does not work (xcrun notarytool store-credentials $notary --apple-id … --team-id …)"
echo "release-local: macOS signed as $mac_id, notarized with the profile $notary"
[ $check_only -eq 0 ] || exit 0

if [ $dry -eq 0 ]; then
  command -v gh >/dev/null || die "gh not found"
  gh auth status >/dev/null 2>&1 || die "gh is not logged in (gh auth login)"
  git ls-remote --exit-code --tags origin "refs/tags/$tag" >/dev/null 2>&1 \
    || die "tag $tag is not on origin; push it first (git push origin $tag). Not done here on purpose"
  gh release view "$tag" >/dev/null 2>&1 || die "no release $tag on GitHub; publish the CLI first (scripts/release-local.sh $tag at the repository root)"
  ! gh release view "$tag" --json assets -q '.assets[].name' | grep -q '\.dmg$' || die "release $tag already has installers"
fi

# ---- 2. build everything ----
scripts/ci-local.sh ${ci_args[@]+"${ci_args[@]}"} || die "ci-local.sh failed; nothing published (logs in out-logs/)"

[ -z "$(git status --porcelain)" ] || { git status --short >&2; die "the build dirtied the working tree"; }
req=('*_arm64.dmg' '*_x64.dmg' '*-setup.exe' '*.deb' '*_aarch64.app.tar.gz' '*_x64.app.tar.gz' SHA256SUMS)
[ $want_appimage -eq 0 ] || req+=('*.AppImage')
for pat in "${req[@]}"; do
  # shellcheck disable=SC2086
  ls out/$pat >/dev/null 2>&1 || die "out/ has no $pat; refusing a partial release"
done

for dmg in out/*.dmg; do
  spctl -a -t open --context context:primary-signature "$dmg" 2>/dev/null || die "$dmg is not notarized (spctl rejects it)"
done

# the update feed (signs the artifacts in out/, writes their .sig next to them)
manifest=out-logs/latest.json
node scripts/update-feed.mjs "$tag" out > "$manifest" || die "latest.json (scripts/update-feed.mjs) failed"

# ---- 3. upload to the release ----
cp out/SHA256SUMS out-logs/SHA256SUMS-desktop
files=()
for f in out/*; do [ -f "$f" ] && [ "$(basename "$f")" != SHA256SUMS ] && [ "${f%.sig}" = "$f" ] && files+=("$f"); done
files+=(out-logs/SHA256SUMS-desktop)
add=out-logs/release-notes-desktop.md
{
  echo
  echo "Desktop installers, built and smoke-tested on $(hostname -s) ($(uname -sm)) with desktop/scripts/ci-local.sh. macOS: signed with a Developer ID and notarized by Apple; Windows and Linux: unsigned (see desktop/README.md). SHA-256:"
  echo '```'
  cat out/SHA256SUMS
  echo '```'
} > "$add"
echo "--- added to the release notes ---"; cat "$add"; echo "---"
upload=(gh release upload "$tag" "${files[@]}")
# last, so the apps are only offered the update once every file it points at is up
upload_manifest=(gh release upload "$tag" "$manifest")
if [ $dry -eq 1 ]; then
  echo "release-local: dry run, would run:"; printf '  %q' "${upload[@]}"; echo
  printf '  %q' "${upload_manifest[@]}"; echo
  echo "  then gh release edit $tag --prerelease=false --latest, and append $add to the notes of $tag"
  exit 0
fi
# one file per call, three tries each: a long upload of everything at once broke off with HTTP 408 at v0.10.0 and
# v0.10.1; --clobber so a retry replaces a half-written asset
for f in "${files[@]}"; do
  for try in 1 2 3; do
    gh release upload "$tag" "$f" --clobber && continue 2
    echo "release-local: upload of $f failed (try $try)"; sleep 10
  done
  die "upload of $f failed three times; rerun the upload from out/ by hand (the build is complete)"
done
"${upload_manifest[@]}" || die "upload of latest.json failed (the installers are up: gh release upload $tag $manifest, then gh release edit $tag --prerelease=false --latest)"
# only now do the apps see the release
gh release edit "$tag" --prerelease=false --latest >/dev/null || die "could not make $tag the latest release: gh release edit $tag --prerelease=false --latest"
echo "release-local: $tag is the latest release"
body=out-logs/release-notes.md
gh release view "$tag" --json body -q .body > "$body" && cat "$add" >> "$body" && gh release edit "$tag" --notes-file "$body" \
  && echo "release-local: installers added to $tag"
