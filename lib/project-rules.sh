# shellcheck shell=bash

PR_MAX_DEPTH=3
PR_ROOT=""
PR_SEEN=""

pr_physical() {
  local path=$1 dir base link hops=0
  while :; do
    dir=$(dirname -- "$path")
    base=$(basename -- "$path")
    case $base in .|..|/) return 1 ;; esac
    dir=$(CDPATH='' cd -P -- "$dir" 2>/dev/null && pwd -P) || return 1
    path="${dir%/}/$base"
    [ -L "$path" ] || break
    hops=$((hops + 1))
    [ "$hops" -le 20 ] || return 1
    link=$(readlink -- "$path") || return 1
    case $link in /*) path=$link ;; *) path="$dir/$link" ;; esac
  done
  printf '%s\n' "$path"
}

pr_inside_root() {
  case $1 in "$PR_ROOT"/*) return 0 ;; esac
  return 1
}

pr_seen() {
  case $'\n'"$PR_SEEN" in *$'\n'"$1"$'\n'*) return 0 ;; esac
  return 1
}

pr_mark_seen() { PR_SEEN="$PR_SEEN$1"$'\n'; }

pr_import_target() {
  case $1 in @*) ;; *) return 1 ;; esac
  case ${1#@} in ''|*[[:space:]]*) return 1 ;; esac
  printf '%s\n' "${1#@}"
}

pr_import() {
  local raw=$1 base=$2 depth=$3 path real
  case $raw in
    [~]|[~]/*) printf '(import outside repo skipped: %s)\n' "$raw"; return 0 ;;
    /*) path=$raw ;;
    *) path="$base/$raw" ;;
  esac
  if ! real=$(pr_physical "$path"); then
    printf '(import not found: %s)\n' "$raw"
  elif ! pr_inside_root "$real"; then
    printf '(import outside repo skipped: %s)\n' "$raw"
  elif [ ! -f "$real" ]; then
    printf '(import not found: %s)\n' "$raw"
  elif pr_seen "$real"; then
    printf '(already included: %s)\n' "${real#"$PR_ROOT"/}"
  elif [ "$depth" -ge "$PR_MAX_DEPTH" ]; then
    printf '(import too deep, skipped: %s)\n' "$raw"
  else
    pr_mark_seen "$real"
    pr_emit_file "$real" "$((depth + 1))"
  fi
}

pr_emit_file() {
  local file=$1 depth=$2 dir line target fenced=0
  dir=$(dirname -- "$file")
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    case $line in '```'*|'~~~'*) fenced=$((1 - fenced)) ;; esac
    if [ "$fenced" = 0 ] && target=$(pr_import_target "$line"); then
      pr_import "$target" "$dir" "$depth"
    else
      printf '%s\n' "$line"
    fi
  done < "$file"
}

pr_emit_top() {
  local name=$1 real
  if ! real=$(pr_physical "$PR_ROOT/$name") || ! pr_inside_root "$real"; then
    printf '\n## %s\n\n(file outside repo skipped: %s)\n' "$name" "$name"
    return 0
  fi
  if pr_seen "$real"; then return 0; fi
  pr_mark_seen "$real"
  printf '\n## %s\n\n' "$name"
  pr_emit_file "$real" 0
}

pr_emit_all() {
  local name header=0
  for name in CLAUDE.md AGENTS.md GEMINI.md; do
    [ -f "$PR_ROOT/$name" ] || [ -L "$PR_ROOT/$name" ] || continue
    if [ "$header" = 0 ]; then
      printf '# Project instructions\n'
      header=1
    fi
    pr_emit_top "$name"
  done
}

project_rules_file() {
  local repo=$1 out=$2
  PR_ROOT=$(CDPATH='' cd -P -- "$repo" 2>/dev/null && pwd -P) || return 1
  PR_SEEN=""
  pr_emit_all > "$out"
}

project_rules_prompt() {
  local rules=$1 child=$2 project=$3 text child_text extra
  text=$(cat "$rules" 2>/dev/null) || return 1
  child_text=$(cat "$child" 2>/dev/null) || return 1
  [ -n "$text" ] && [ -n "$child_text" ] || return 1
  text="$text"$'\n'"$child_text"
  extra=$(cat "$project" 2>/dev/null) || extra=""
  if [ -n "$extra" ]; then text="$text"$'\n\n'"$extra"; fi
  printf '%s\n' "$text"
}
