#!/bin/bash
set -euo pipefail
unset CDPATH

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO="$(cd "$SCRIPT_DIR/../.." && pwd -P)"
DEFAULT_SRC="$REPO/app/release/mac-arm64/ai-orchestrator.app"
SRC="${1:-$DEFAULT_SRC}"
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

if [ "$SRC" = "$DEFAULT_SRC" ]; then
  register_tool lsregister "$LSREGISTER" -u "$SRC"
fi
