# macOS signing and notarization: plan

Written 2026-12-08. Decision in DESIGN § Desktop app, *macOS signing*; how-to in `desktop/README.md` § Signing.

## Why

The macOS app has been ad-hoc signed. macOS keeps what the user allowed an app (keychain items such as the
safeStorage key of remembered Assistant keys, folder access) by the app's *designated requirement*; for an ad-hoc
app that is the cdhash of the exact build, so every update asks for all of it again. Signed with a Developer ID the
requirement is the bundle id plus the team, the same for every release. A notarized app also opens from a
browser download without the Privacy & Security → *Open Anyway* detour.

## Status

| | Step | Who | State |
|---|---|---|---|
| 1 | Join the Apple Developer Program | owner | done 2026-12-08 (team UN99B3NKXM, Individual) |
| 2 | Developer ID certificate, notary credentials | owner | done 2026-12-08 (certificate valid to 2028-01-07; profile `mtkprof-notary`) |
| 3 | Build scripts: sign, notarize, check; release guard; docs | Claude | done |
| 4 | First signed build and smoke | Claude | done 2026-12-08 (below) |
| 5 | Commit and push | Claude | done |
| 6 | First signed release | owner + Claude | done: v0.10.1 2026-12-08 (D2: ended on 0.10.1, route not recorded); D3 passed 0.10.2 → 0.10.3 on 2026-12-14 |
| 7 | Follow-ups (updater) | Claude | after 6, owner picks |

Step 4, 2026-12-08: `ci-local.sh --only macos` passed all 13 steps in 12 min (notarization ~1.5 min per app,
1.5–3 min per DMG). Both apps: designated requirement `identifier "com.davidbudac.mtkprof" and anchor apple generic
and … leaf[subject.OU] = UN99B3NKXM`, hardened runtime, `allow-jit` only; the smoke (engine start, crash restart,
renderer) passed on arm64 and x64 with no further entitlement. Quarantined copies of both DMGs, the apps copied out
of them and the extracted `.app.tar.gz`: `spctl` *accepted, source=Notarized Developer ID*, `stapler validate` OK.

Already verified for step 3: the ad-hoc path is unchanged (`ci-local.sh --only macos --arm64`: DMG, `.app.tar.gz`
and smoke pass; the app is still `Signature=adhoc`).

## Phase A: Apple account (owner)

Once developer.apple.com/account shows the membership active (Apple can take up to ~48 h):

1. **Certificate.** Xcode → Settings → Accounts → the team → *Manage Certificates…* → **+** →
   **Developer ID Application**. It lands in the login keychain with its private key.
   *What happened 2026-12-08:* Xcode answered "only the Account Holder" (on an Individual team, where the owner is
   the Account Holder) and Keychain Access's *Request a Certificate* failed ("item could not be found"). What worked:
   key and CSR with `openssl` (key in `~/.config/mtkprof/`), CSR uploaded on developer.apple.com (Developer ID
   Application, G2 Sub-CA), the `.cer` joined with the key into `developer-id.p12` (`openssl pkcs12 -export -legacy`)
   and imported with `security import … -T /usr/bin/codesign`.
2. **Back it up.** Keychain Access → the certificate → *Export…* → `.p12` with a password, kept next to
   the updater key (`~/.config/mtkprof/updater.key`). Without it a new certificate works too, but a lost key cannot be recovered.
3. **App-specific password.** appleid.apple.com → Sign-In and Security → App-Specific Passwords → `mtkprof-notary`.
4. **Notary profile** (the password stays in the keychain, never in a script or the environment):
   ```sh
   xcrun notarytool store-credentials mtkprof-notary --apple-id <Apple ID> --team-id <Team ID>
   ```
   The Team ID (10 characters) is under Membership details.
5. **Check.**
   ```sh
   security find-identity -v -p codesigning          # lists "Developer ID Application: … (<Team ID>)"
   xcrun notarytool history --keychain-profile mtkprof-notary   # answers, no error
   ```
   Then tell Claude.

## Phase B: what the scripts do (written, step 3)

- `desktop/scripts/ci-local.sh`, `mac_signing`: finds the *Developer ID Application* identity. With it:
  electron-builder signs under the hardened runtime with `desktop/build/entitlements.mac.plist` (V8's JIT only, no
  library-validation exception), notarizes and staples the app (`APPLE_KEYCHAIN_PROFILE`, from
  `MTKPROF_NOTARY_PROFILE`, default `mtkprof-notary`); `gatekeeper` then requires `codesign --verify --deep
  --strict`, `stapler validate` and `spctl` *source=Notarized Developer ID*; each DMG is signed, notarized
  (`notarytool submit --wait`), stapled and checked with `spctl`. The `.app.tar.gz` of the updater is packed after
  the stapling, so it carries the ticket. Without the identity: ad-hoc as before, recorded as skipped.
- `electron-builder.yml` stays ad-hoc, so `build-mac-quick.sh` and `pnpm dist` need no certificate.
- `desktop/scripts/release-local.sh` refuses without the identity or a working notary profile (also with
  `--check-only`) and refuses DMGs `spctl` rejects. **Until Phase A is done no release can be published.**
- Docs: DESIGN (decision), `desktop/README.md` § Signing, `docs/DESKTOP.md` (install, updates).

## Phase C: first signed build (Claude)

1. `desktop/scripts/ci-local.sh --only macos` (both archs; notarization takes minutes per app and per DMG).
2. Look at the log for electron-builder's signing and notarization lines; `codesign -d -r-` on the app must show
   `identifier "com.davidbudac.mtkprof" and anchor apple generic and … leaf[subject.OU] = <Team ID>`, not a cdhash.
3. The smoke (`scripts/smoke.sh`) runs the signed app under the hardened runtime. Watch for: the engine sidecar
   (`Contents/Resources/bin/mtkprof-engine`) starting, the renderer not crashing (a JIT entitlement problem shows as
   a blank window or a crash at start). If something fails, add the narrowest entitlement that fixes it (e.g.
   `allow-unsigned-executable-memory`) and note why in the plist.
4. Gatekeeper as a user sees it: copy a DMG with a quarantine flag (`xattr -w com.apple.quarantine …`), open it,
   drag the app to a scratch folder, open it: one "downloaded from the internet" question, no block.
5. Commit (scripts, entitlements, docs, this plan) and push.

## Phase D: first signed release (owner + Claude)

1. Bump the version, tag, `scripts/release-local.sh <tag>` at the root, then `desktop/scripts/release-local.sh <tag>`
   on the Mac (the guard now checks the certificate and the profile first).
2. **Migration test, v0.10.0 (ad-hoc) → signed**, on this Mac, in `/Applications`: *mtkprof → Check for Updates…* →
   *Install and restart*. Expected: the bundle is swapped and relaunched; macOS asks one last time for the keychain
   key and folders. Not tried before: macOS App Management may stop an ad-hoc app from replacing a bundle in
   `/Applications`; then the toast shows the error and the release link, and this one update is installed by hand
   from the DMG. Either way, write the result into HANDOFF.
3. **Persistence test**, signed → next signed release (or a local feed, `MTKPROF_UPDATE_FEED` with a smoke
   profile): no permission prompts after the update. This is the point of the whole change.
   **Result 2026-12-14**: 0.10.1 → 0.10.2 → 0.10.3 through *Check for Updates…* → *Install and restart* in
   `/Applications` on this Mac; the owner reports both updates fine ("all good"), no prompts reported. While
   v0.10.3 was being built the app showed it with "no latest.json … HTTP 404": the CLI leg had published the
   release as latest before the desktop leg uploaded the feed; since `1d3d892` the CLI leg publishes a
   pre-release and the desktop leg makes it the latest after `latest.json`.

## Phase E: follow-ups (from the updater review of 2026-12-08; owner picks)

1. **Windows in-place updates**: `update-feed.mjs --with-windows` in `release-local.sh`, after one real try on a
   Windows machine (the NSIS flags `--updated /S --force-run` have never run). Needs a Windows box.
2. **macOS "Move to Applications"** on first start when the app runs from the DMG or a translocated copy
   (`app.moveToApplicationsFolder()`), so in-place updates apply.
3. **Fallback download**: where the app cannot install in place, download the platform's installer (DMG, setup.exe,
   .deb), verified, into Downloads and reveal it, instead of opening the release page. Needs `update-feed.mjs` to
   sign the DMGs and setup.exe too, under feed keys the Tauri updater does not read.
4. **Team check before the macOS swap**: `codesign --verify --deep --strict -R '=anchor apple generic and
   certificate leaf[subject.OU] = "<Team ID>"'` on the extracted bundle, next to the minisign check.

## Risks

- Apple's activation or notarization service is slow or down: the release waits (notarytool has a 30 min timeout per DMG).
- The certificate expires 2028-01-07; notarized builds keep working, new ones need a renewed certificate.
- Losing the `.p12` and the Mac at once: a new certificate from the same team keeps the same designated
  requirement, so users keep their permissions.
