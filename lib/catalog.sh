# shellcheck shell=bash

catalog_file() {
  if [ -n "${CATALOG_FILE+x}" ]; then
    printf '%s\n' "$CATALOG_FILE"
  elif [ -n "${IMPL_HOME:-}" ]; then
    printf '%s/config/catalog.json\n' "$IMPL_HOME"
  elif [ -n "${AI_HOME:-}" ]; then
    printf '%s/config/catalog.json\n' "$AI_HOME"
  fi
}

catalog_err() {
  if [ -n "${PROG:-}" ]; then
    printf '%s: %s\n' "$PROG" "$1" >&2
  else
    printf '%s\n' "$1" >&2
  fi
}

catalog_jq() {
  local bin
  bin=$(command -v jq 2>/dev/null || true)
  if [ -z "$bin" ] && [ -x /opt/homebrew/bin/jq ]; then bin=/opt/homebrew/bin/jq; fi
  if [ -z "$bin" ] && [ -x /usr/local/bin/jq ]; then bin=/usr/local/bin/jq; fi
  [ -n "$bin" ] || return 1
  printf '%s\n' "$bin"
}

catalog_check() {
  local f jq_bin
  if [ $# -gt 0 ]; then f=$1; else f=$(catalog_file); fi
  if [ -z "$f" ] || [ ! -f "$f" ] || [ ! -r "$f" ]; then
    catalog_err "catalog missing or invalid: $f"
    return 2
  fi
  if ! jq_bin=$(catalog_jq); then
    catalog_err "jq not found (brew install jq)"
    return 2
  fi
  if ! "$jq_bin" -e '
    type == "object"
    and .schema == 1
    and (.efforts | type == "array")
    and (.coordinators | type == "object")
    and (.implementers | type == "object")
    and ([.coordinators[]] | all(
      type == "object"
      and (.modes | type == "object" and length > 0)
      and (.defaultMode | type == "string")
      and (.modes[.defaultMode] != null)
      and ([.modes[]] | all(
        type == "object"
        and (.acp | type == "string" and length > 0)
        and (has("cli") and (.cli == null or (.cli | type == "string" and length > 0)))
        and (.label | type == "string" and length > 0)
        and (.description | type == "string")
      ))
    ))
  ' "$f" >/dev/null 2>&1; then
    catalog_err "catalog missing or invalid: $f"
    return 2
  fi
}

catalog_value() {
  local f expr=$1 jq_bin
  shift
  f=$(catalog_file)
  catalog_check "$f" || return 2
  jq_bin=$(catalog_jq)
  if [ $# -gt 0 ]; then
    "$jq_bin" -r "$@" "$expr" "$f"
  else
    "$jq_bin" -r "$expr" "$f"
  fi
}

catalog_alias_id() {
  local f backend=$1 alias=$2 jq_bin
  f=$(catalog_file)
  catalog_check "$f" || return 2
  jq_bin=$(catalog_jq)
  # shellcheck disable=SC2016
  "$jq_bin" -r --arg b "$backend" --arg a "$alias" '.implementers[$b].models[$a].id // empty' "$f"
}
