# shellcheck shell=bash

LIMITS_ENTRIES=()

effort_rank() {
  case $1 in
    low) echo 0 ;;
    medium) echo 1 ;;
    high) echo 2 ;;
    xhigh) echo 3 ;;
    max) echo 4 ;;
    *) return 1 ;;
  esac
}

effort_name() {
  case $1 in
    0) echo low ;;
    1) echo medium ;;
    2) echo high ;;
    3) echo xhigh ;;
    4) echo max ;;
    *) return 1 ;;
  esac
}

effort_lower() {
  case $1 in
    max) echo xhigh ;;
    xhigh) echo high ;;
    high) echo medium ;;
    medium) echo low ;;
    *) return 1 ;;
  esac
}

limits_err() {
  if [ -n "${PROG:-}" ]; then
    printf '%s: %s\n' "$PROG" "$1" >&2
  else
    printf '%s\n' "$1" >&2
  fi
}

limits_bad() {
  LIMITS_ENTRIES=()
  limits_err "bad AI_IMPL_LIMITS item: $1"
  return 2
}

limit_valid() {
  effort_rank "${1%+fixed}" >/dev/null
}

limits_parse() {
  local raw item b e seen="," items=()
  LIMITS_ENTRIES=()
  raw=$(printf '%s' "${1:-}" | tr -d '[:space:]')
  [ -n "$raw" ] || return 0
  case $raw in ,*|*,|*,,*) limits_bad "$raw"; return 2 ;; esac
  IFS=, read -r -a items <<< "$raw"
  for item in "${items[@]}"; do
    case $item in *:*) ;; *) limits_bad "$item"; return 2 ;; esac
    b=${item%%:*}
    e=${item#*:}
    case $b in ''|[!a-z0-9]*|*[!a-z0-9_-]*) limits_bad "$item"; return 2 ;; esac
    limit_valid "$e" || { limits_bad "$item"; return 2; }
    case $seen in *",$b,"*) limits_bad "$item"; return 2 ;; esac
    seen="$seen$b,"
    LIMITS_ENTRIES+=("$b:$e")
  done
}

limit_entry() {
  local backend=$1 entry
  for entry in ${LIMITS_ENTRIES[@]+"${LIMITS_ENTRIES[@]}"}; do
    if [ "${entry%%:*}" = "$backend" ]; then
      printf '%s\n' "${entry#*:}"
      return 0
    fi
  done
  return 0
}

limit_for() {
  local value
  value=$(limit_entry "$1")
  printf '%s\n' "${value%+fixed}"
}

limit_allows_fixed() {
  case $(limit_entry "$1") in *+fixed) return 0 ;; esac
  return 1
}

limit_text() {
  local value=${1#*:}
  case $value in
    *+fixed) printf '%s %s (fixed-effort models allowed)\n' "${1%%:*}" "${value%+fixed}" ;;
    *) printf '%s %s\n' "${1%%:*}" "$value" ;;
  esac
}

limits_format() {
  local out="" entry
  for entry in ${LIMITS_ENTRIES[@]+"${LIMITS_ENTRIES[@]}"}; do
    out="${out:+$out, }$(limit_text "$entry")"
  done
  printf '%s\n' "$out"
}
