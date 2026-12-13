#!/bin/sh

IMPL='@IMPL_BIN@'

if [ -z "${AI_COORDINATOR:-}" ]; then
  cat >/dev/null 2>&1
  exit 0
fi

out=$("$IMPL" mode-text --hook 2>/dev/null) || exit 0
if [ -n "$out" ]; then printf '%s\n' "$out"; fi
exit 0
