#!/usr/bin/env bash
#
# Prove that a global `pnpm add -g infra-kit` yields WORKING binaries. Table tests cannot do this: the
# bugs in this class (a missing hashbang, a bin the package.json never declared, sibling-bundle
# resolution through a shim, macOS `/var` -> `/private/var` realpath asymmetry, a launcher the tarball
# forgot) only exist in a real install tree.
#
# Published 0.1.130 shipped a `dist/cli.js` with no hashbang, so the global bin died with a shell syntax
# error. Nothing in `pnpm run qa` noticed, because `qa` never builds and never installs.
#
# `pnpm pack` (not a raw tarball of the working tree) is deliberate: `pack` runs the `prepack` script,
# which rebuilds `dist/`. So this exercises the very build hook that guards `publish` and asserts against
# the exact bytes npm would upload. NOTE: `pack` does NOT run `prepublishOnly` — that hook only fires on
# `publish` — which is why `prepack` must exist and why this script packs rather than trusting `dist/`.
#
# pnpm, not npm: every machine runs infra-kit from a pnpm global install, and the Claude Code hooks reach
# `ik-hook` through pnpm's `sh` shim, which `exec`s node itself. The shim never reads the hashbang, so the
# hashbang is proven separately, by executing the bin targets directly.
#
# Isolation: PNPM_HOME, the store, and pnpm's XDG config/cache/data/state dirs all live under one temp
# root, so the user's real global install is never read or written.
#
# Usage: apps/infra-kit/cli/scripts/smoke-global-install.sh [--tarball-dir <dir>] [--keep <new dir>]
#   --tarball-dir  install the infra-kit and @slip-stream-kit/config tarballs found there (CI: the
#                  release-artifacts/ that pack-release.mjs wrote) instead of packing the working tree
#   --keep         install under <new dir> and leave it there; bench.mjs reads <dir>/smoke-install.json
set -euo pipefail

PKG_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="$(cd "$PKG_DIR/../../.." && pwd)"
TARBALL_DIR=""
KEEP=""

while [ $# -gt 0 ]; do
  case "$1" in
    --tarball-dir) TARBALL_DIR="$(cd "$2" && pwd)"; shift 2 ;;
    --keep) KEEP="$2"; shift 2 ;;
    *) echo "usage: $0 [--tarball-dir <dir>] [--keep <new dir>]" >&2; exit 64 ;;
  esac
done

if [ -n "$KEEP" ]; then
  # A fresh directory only: a reused one could hold a stale install that reports a false green.
  mkdir "$KEEP"
  ROOT="$(cd "$KEEP" && pwd)"
else
  ROOT="$(mktemp -d)"
  trap 'rm -rf "$ROOT"' EXIT
fi

FAILURES=0

# Every assertion is explicit. A filtered/proxied runner can report exit 0 for a failing command, so we
# never rely on `set -e` alone to catch a bad step.
check() {
  local label="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    echo "  ok    $label"
  else
    echo "  FAIL  $label"
    FAILURES=$((FAILURES + 1))
  fi
}

# Same, for an assertion that needs a pipeline. Passing a pipeline to `check` would pipe *check's* own
# stdout into the next stage instead of the command's.
check_sh() {
  local label="$1"
  local script="$2"
  if bash -c "$script" >/dev/null 2>&1; then
    echo "  ok    $label"
  else
    echo "  FAIL  $label"
    FAILURES=$((FAILURES + 1))
  fi
}

find_tarball() {
  local found
  found="$(find "$1" -maxdepth 1 -name "$2" | head -1)"
  test -n "$found" || { echo "FAIL: no $2 in $1" >&2; exit 1; }
  echo "$found"
}

if [ -z "$TARBALL_DIR" ]; then
  echo "==> packing (runs prepack -> clean + build)"
  TARBALL_DIR="$ROOT/pack"
  mkdir "$TARBALL_DIR"
  (cd "$PKG_DIR" && pnpm pack --pack-destination "$TARBALL_DIR" >/dev/null)
  # The CLI depends on the config package of the same release, which may not be on the registry yet.
  (cd "$PKG_DIR/../config" && pnpm pack --pack-destination "$TARBALL_DIR" >/dev/null)
fi
TARBALL="$(find_tarball "$TARBALL_DIR" 'infra-kit-*.tgz')"
CONFIG_TARBALL="$(find_tarball "$TARBALL_DIR" 'slip-stream-kit-config-*.tgz')"
echo "    tarball: $TARBALL"

export PNPM_HOME="$ROOT/pnpm-home"
export XDG_CONFIG_HOME="$ROOT/xdg/config" XDG_CACHE_HOME="$ROOT/xdg/cache"
export XDG_DATA_HOME="$ROOT/xdg/data" XDG_STATE_HOME="$ROOT/xdg/state"
BIN="$PNPM_HOME/bin"
mkdir -p "$BIN" "$XDG_CONFIG_HOME/pnpm"
# pnpm refuses a global install whose bin dir is not on PATH.
export PATH="$BIN:$PATH"

# Resolves the CLI's `@slip-stream-kit/config` range to this release's own config tarball. pnpm 12 has no
# overrides for global installs; a global pnpmfile is the one hook it reads (measured on 12.5 and 12.18).
cat >"$ROOT/pnpmfile.cjs" <<EOF
module.exports = {
  hooks: {
    readPackage(pkg) {
      if (pkg.name === 'infra-kit' && pkg.dependencies?.['@slip-stream-kit/config']) {
        pkg.dependencies['@slip-stream-kit/config'] = 'file:$CONFIG_TARBALL'
      }
      return pkg
    },
  },
}
EOF
printf 'globalPnpmfile: %s\n' "$ROOT/pnpmfile.cjs" >"$XDG_CONFIG_HOME/pnpm/config.yaml"

echo "==> installing globally into $PNPM_HOME"
# From $ROOT: a cwd inside the repo would apply the workspace's pnpm settings to a global install.
if ! (cd "$ROOT" && pnpm add -g --store-dir="$ROOT/store" "$TARBALL" >"$ROOT/install.log" 2>&1); then
  cat "$ROOT/install.log"
  echo "FAIL: pnpm add -g exited non-zero"
  exit 1
fi
echo "    installed"

# The shim names its target on its last line; the package is two levels above `dist/ik-hook.js`.
SHIM_TARGET="$(sed -n 's/^# cmd-shim-target=//p' "$BIN/ik-hook")"
test -n "$SHIM_TARGET" || { echo "FAIL: $BIN/ik-hook carries no cmd-shim-target line"; exit 1; }
INSTALLED="$(cd "$(dirname "$SHIM_TARGET")/.." && pwd)"

echo "==> assertions"
# Every bin, by ABSOLUTE path. Invoking a bare `ik` could resolve some other `ik` already on PATH and
# report a false green — the failure mode this script exists to prevent.
for bin in infra-kit ik ik-mcp ik-hook; do
  check "bin/$bin exists and is executable" test -x "$BIN/$bin"
done

check_sh "dist/cli.js carries the hashbang" \
  "head -1 '$INSTALLED/dist/cli.js' | grep -qx '#!/usr/bin/env node'"
check_sh "dist/ik-hook.js carries the hashbang" \
  "head -1 '$INSTALLED/dist/ik-hook.js' | grep -qx '#!/usr/bin/env node'"

# The background worker is spawned as `node dist/update-check.js`, never exec'd, so it must NOT have one.
check_sh "dist/update-check.js has no hashbang" \
  "! head -1 '$INSTALLED/dist/update-check.js' | grep -q '^#!'"

check "dist/update-check.js was published" test -f "$INSTALLED/dist/update-check.js"

# `ik invoke` spawns it as `node dist/invoke-child.js`.
check_sh "dist/invoke-child.js has no hashbang" \
  "! head -1 '$INSTALLED/dist/invoke-child.js' | grep -q '^#!'"

check "dist/invoke-child.js was published" test -f "$INSTALLED/dist/invoke-child.js"

# `ik dev` spawns a copy of it as `node event-child.mjs`; `dist-shebang.test.ts` proves the file is self-contained.
check_sh "dist/event-child.js has no hashbang" \
  "! head -1 '$INSTALLED/dist/event-child.js' | grep -q '^#!'"

check "dist/event-child.js was published" test -f "$INSTALLED/dist/event-child.js"
check "dist/claude-hooks/ik-hook-launcher.mjs was published" test -f "$INSTALLED/dist/claude-hooks/ik-hook-launcher.mjs"

# The real proof the hashbang works: exec the bin target itself, as a shell would through a symlink.
if VERSION_OUT="$("$INSTALLED/dist/cli.js" version 2>&1)"; then
  echo "  ok    dist/cli.js runs when exec'd directly (prints: ${VERSION_OUT})"
else
  echo "  FAIL  dist/cli.js exec'd directly exited non-zero: ${VERSION_OUT}"
  FAILURES=$((FAILURES + 1))
fi

if VERSION_OUT="$("$BIN/ik" version 2>&1)"; then
  echo "  ok    \`ik version\` exits 0 through the shim (prints: ${VERSION_OUT})"
else
  echo "  FAIL  \`ik version\` exited non-zero: ${VERSION_OUT}"
  FAILURES=$((FAILURES + 1))
fi

echo "==> claude hooks through the real shim"
if node "$REPO_ROOT/scripts/claude-hooks/smoke-hooks.mjs" --bin-dir "$BIN" --package-dir "$INSTALLED"; then
  :
else
  FAILURES=$((FAILURES + 1))
fi

if [ -n "$KEEP" ]; then
  printf '{"binDir":"%s","packageDir":"%s"}\n' "$BIN" "$INSTALLED" >"$ROOT/smoke-install.json"
  echo "    kept: $ROOT/smoke-install.json"
fi

echo
if [ "$FAILURES" -eq 0 ]; then
  echo "✅ global install smoke test passed"
else
  echo "❌ $FAILURES assertion(s) failed"
  exit 1
fi
