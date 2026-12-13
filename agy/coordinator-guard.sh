#!/bin/bash
set -uo pipefail

if [ "${AI_COORDINATOR:-}" != agy ]; then
  cat >/dev/null 2>&1 || true
  exit 0
fi

input=$(cat 2>/dev/null || true)

deny_chain() {
  printf '{"decision":"deny","reason":"run impl as one plain command, with nothing chained or redirected"}\n'
  exit 0
}

starts_with_impl() {
  local trimmed word
  trimmed="${1#"${1%%[![:space:]]*}"}"
  word="${trimmed%%[[:space:]\;\&\|\<\>\(\)\`\$]*}"
  word="${word//[\"\'\\]/}"
  case $word in impl|*/impl) return 0 ;; esac
  return 1
}

check_line() {
  starts_with_impl "$1" || exit 0
  case $1 in
    *'&'*|*'|'*|*';'*|*'>'*|*'<'*|*\`*|*"\$("*|*$'\n'*|*$'\r'*) deny_chain ;;
  esac
  exit 0
}

check_raw_input() {
  local rest value
  rest=${input#*\"CommandLine\"}
  [ "$rest" != "$input" ] || exit 0
  rest=${rest#"${rest%%[![:space:]]*}"}
  rest=${rest#:}
  rest=${rest#"${rest%%[![:space:]]*}"}
  rest=${rest#\"}
  value=${rest%%\"*}
  starts_with_impl "$value" || exit 0
  case $value in *\\*) deny_chain ;; esac
  check_line "$value"
}

if ! command -v jq >/dev/null 2>&1 || ! jq -e 'type == "object"' <<< "$input" >/dev/null 2>&1; then
  check_raw_input
fi

name=$(jq -r '.toolCall.name // empty | strings' <<< "$input" 2>/dev/null || true)
[ "$name" = run_command ] || exit 0
check_line "$(jq -r '.toolCall.args.CommandLine // empty | strings' <<< "$input" 2>/dev/null || true)"
