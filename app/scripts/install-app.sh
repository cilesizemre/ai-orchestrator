#!/bin/bash
set -euo pipefail
unset CDPATH

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO="$(cd "$SCRIPT_DIR/../.." && pwd -P)"
RELEASE_BUNDLES=()
SRC="${1:-}"
DEST_DIR="$HOME/Applications"
DEST="$DEST_DIR/ai-orchestrator.app"
STAGING_DIR=""
LSREGISTER="${AIO_LSREGISTER-/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister}"
MDIMPORT="${AIO_MDIMPORT-mdimport}"

cleanup() {
  if [ -n "$STAGING_DIR" ]; then
    rm -rf -- "$STAGING_DIR"
  fi
}

register_tool() {
  local label=$1 tool=$2
  shift 2
  if [ -z "$tool" ] || ! command -v "$tool" >/dev/null 2>&1; then
    printf 'install-app: note: %s not found; skipping\n' "$label"
    return 0
  fi
  if ! "$tool" "$@" >/dev/null 2>&1; then
    printf 'install-app: note: %s failed; continuing\n' "$label"
  fi
}

find_release_bundles() {
  local bundle
  for bundle in "$REPO"/app/release/mac*/ai-orchestrator.app; do
    if [ -d "$bundle" ]; then
      RELEASE_BUNDLES+=("$bundle")
    fi
  done
}

is_release_bundle() {
  local bundle
  for bundle in ${RELEASE_BUNDLES[@]+"${RELEASE_BUNDLES[@]}"}; do
    if [ "$1" = "$bundle" ]; then
      return 0
    fi
  done
  return 1
}

find_release_bundles
if [ -z "$SRC" ]; then
  case ${#RELEASE_BUNDLES[@]} in
    0)
      printf 'install-app: bundle not found: %s\n' "$REPO/app/release/mac*/ai-orchestrator.app" >&2
      exit 1
      ;;
    1)
      SRC=${RELEASE_BUNDLES[0]}
      ;;
    *)
      printf 'install-app: more than one bundle found; pass the one to install as an argument:\n' >&2
      printf '  %s\n' "${RELEASE_BUNDLES[@]}" >&2
      exit 1
      ;;
  esac
fi
if [ ! -d "$SRC" ]; then
  printf 'install-app: bundle not found: %s\n' "$SRC" >&2
  exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
  printf 'install-app: python3 is required for atomic bundle installation\n' >&2
  exit 1
fi

mkdir -p "$DEST_DIR"
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
STAGING_DIR=$(mktemp -d "$DEST_DIR/.ai-orchestrator.app.tmp-XXXXXXXX")
STAGED="$STAGING_DIR/ai-orchestrator.app"
ditto "$SRC" "$STAGED"
EXECUTABLE="$STAGED/Contents/MacOS/ai-orchestrator"
if [ ! -d "$STAGED" ] || [ -L "$STAGED" ] || [ ! -f "$STAGED/Contents/Info.plist" ] ||
  [ ! -f "$EXECUTABLE" ] || [ ! -x "$EXECUTABLE" ]; then
  printf 'install-app: incomplete bundle: %s\n' "$SRC" >&2
  exit 1
fi

# Both bundles are on the destination volume. After a swap, cleanup removes
# the old bundle from staging while the newly installed bundle stays in place.
python3 -I -B - "$STAGED" "$DEST" <<'PY'
import ctypes
import os
import stat
import sys

RENAME_SWAP = 0x00000002
RENAME_EXCL = 0x00000004
source, destination = sys.argv[1:]

try:
    rename = ctypes.CDLL(None, use_errno=True).renamex_np
    rename.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
    try:
        existing = os.lstat(destination)
    except FileNotFoundError:
        flags = RENAME_EXCL
    else:
        if not stat.S_ISDIR(existing.st_mode):
            raise OSError('the destination is not a bundle directory')
        flags = RENAME_SWAP

    if rename(os.fsencode(source), os.fsencode(destination), flags) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
except (AttributeError, OSError) as error:
    raise SystemExit(f'install-app: cannot atomically install {destination}: {error}') from None
PY

register_tool lsregister "$LSREGISTER" -f "$DEST"
register_tool mdimport "$MDIMPORT" "$DEST"

if is_release_bundle "$SRC"; then
  register_tool lsregister "$LSREGISTER" -u "$SRC"
fi
