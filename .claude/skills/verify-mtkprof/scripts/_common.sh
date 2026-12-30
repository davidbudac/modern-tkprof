# sourced by the other scripts. Resolves the desktop dir (REPO), state dir and the state file.
SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(cd "$SKILL_DIR/../../../desktop" && pwd)"   # the desktop client; the engine and web/ are its parent
ROOT="${VERIFY_MTKPROF_ROOT:-/tmp/verify-mtkprof}"   # scratch + evidence root (evidence survives cleanup); set the env var to run beside another instance
STATE="$ROOT/state.env"                  # written by launch.sh, read by everything else
# Playwright is not a dependency of the repo: $VERIFY_MTKPROF_PW, else the first of the known installs (drive.mjs has the same list).
PW="${VERIFY_MTKPROF_PW:-}"
for c in "$HOME/.claude/skills/deck-to-pptx/node_modules/playwright/index.mjs" "$HOME/github/awr-capacity-forecast/app/node_modules/playwright/index.mjs"; do
  [ -n "$PW" ] || { [ -f "$c" ] && PW="$c"; }
done
case "$(uname -s)" in Darwin) os=mac;; *) os=linux;; esac
case "$(uname -m)" in arm64|aarch64) arch=arm64;; *) arch=x64;; esac
ENGINE_BIN="$REPO/binaries/$os-$arch/mtkprof-engine"   # pnpm build:engine writes it there
free_port() { python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])'; }
