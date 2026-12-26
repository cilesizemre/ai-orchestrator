#!/bin/bash
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SKIPPED=0
MODE=install
APP_MODE=auto
AGY_HOOKS="$HOME/.gemini/config/hooks.json"
AGY_SHARE="$HOME/.local/share/ai-impl/agy"
AGY_MANIFEST="$AGY_SHARE/manifest"
AGY_SCRIPTS=(child-guard.sh coordinator-guard.sh role-hook.sh)
APP_DEST="$HOME/Applications/ai-orchestrator.app"
OLD_LINKS=("$HOME/.local/bin/ai-ui")
LINK_SOURCES=(skill/ai-impl skill/ai-impl bin/impl bin/ai bin/ai-orchestrator)
LINK_PATHS=(
  "$HOME/.gemini/config/skills/ai-impl"
  "$HOME/.agents/skills/ai-impl"
  "$HOME/.local/bin/impl"
  "$HOME/.local/bin/ai"
  "$HOME/.local/bin/ai-orchestrator"
)
PROBLEMS=""

usage() {
  cat <<'EOF'
Usage: ./install.sh [--app | --no-app]
       ./install.sh --uninstall [--app]

  --app        Build and install the desktop app, even when it is up to date.
  --no-app     Do not touch the desktop app.
  --uninstall  Remove what this script installed. Add --app to remove the app too.

Exit codes: 0 done, 1 something was skipped, 2 nothing was done.
EOF
}

usage_error() {
  echo "install: $1" >&2
  echo "Run './install.sh --help' for usage." >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case $1 in
    --app) [ "$APP_MODE" != skip ] || usage_error "--app and --no-app cannot be used together"; APP_MODE=force ;;
    --no-app) [ "$APP_MODE" != force ] || usage_error "--app and --no-app cannot be used together"; APP_MODE=skip ;;
    --uninstall) MODE=uninstall ;;
    -h|--help) usage; exit 0 ;;
    *) usage_error "unknown option: $1" ;;
  esac
  shift
done

agy_hooks_json() {
  jq --arg d "$AGY_SHARE" '
    def shell_quote: if test("^[A-Za-z0-9/._+-]+$") then . else "\u0027" + gsub("\u0027"; "\u0027\\\u0027\u0027") + "\u0027" end;
    walk(if type == "string" and startswith("@AGY_DIR@") then ($d + ltrimstr("@AGY_DIR@") | shell_quote) else . end)' "$REPO/agy/hooks.json"
}

role_hook_impl_path() {
  local q="'" value=$1
  value=${value//$q/$q\\$q$q}
  printf '%s' "$value" | sed 's/[\\|&]/\\&/g'
}

problem() {
  case $PROBLEMS in
    *"|$1|"*) return 0 ;;
  esac
  PROBLEMS="$PROBLEMS|$1|"
  echo "install: $1" >&2
}

check_newlines() {
  local path bad=0
  for path in "$@"; do
    case $path in
      *$'\n'*) echo "install: cannot use a path with a newline: $(printf '%q' "$path")" >&2; bad=1 ;;
    esac
  done
  return "$bad"
}

check_parent() {
  local dir
  dir=$(dirname "$1")
  while [ ! -e "$dir" ] && [ ! -L "$dir" ]; do
    dir=$(dirname "$dir")
  done
  if [ ! -d "$dir" ]; then
    problem "$dir is not a directory"
  elif [ ! -w "$dir" ]; then
    problem "cannot write to $dir"
  fi
}

check_managed() {
  check_parent "$1"
  if [ -e "$1" ] && [ ! -L "$1" ] && [ ! -f "$1" ]; then
    problem "$1 is not a regular file"
  fi
}

link_target() {
  local target dir
  target=$(readlink "$1") || return 1
  case $target in
    /*) ;;
    *) target="$(dirname "$1")/$target" ;;
  esac
  dir=$(dirname "$target")
  if [ -d "$dir" ]; then
    target="$(cd "$dir" && pwd -P)/$(basename "$target")"
  fi
  printf '%s\n' "$target"
}

in_repo() {
  case $1 in
    "$REPO"/*) return 0 ;;
  esac
  return 1
}

links_into_repo() {
  [ -L "$1" ] || return 1
  in_repo "$(readlink "$1")" || in_repo "$(link_target "$1")"
}

links_into_missing_checkout() {
  local target root
  target=$(link_target "$1") || return 1
  case $target in
    */"$2") root=${target%/"$2"} ;;
    *) return 1 ;;
  esac
  [ "$(basename "$root")" = ai-orchestrator ] && [ ! -e "$target" ] && [ ! -e "$root" ]
}

preflight() {
  local i path
  check_newlines "$REPO" "$HOME" || return 1
  [ -d "$HOME" ] || problem "$HOME is not a directory"
  for i in "${!LINK_PATHS[@]}"; do
    path=${LINK_PATHS[$i]}
    if [ -L "$path" ] && [ "$(readlink "$path")" = "$REPO/${LINK_SOURCES[$i]}" ]; then
      continue
    fi
    check_parent "$path"
  done
  for path in "${OLD_LINKS[@]}"; do
    if links_into_repo "$path"; then
      check_parent "$path"
    fi
  done
  for path in "${AGY_SCRIPTS[@]}"; do
    check_managed "$AGY_SHARE/$path"
  done
  check_managed "$AGY_MANIFEST"
  check_managed "$AGY_HOOKS"
  if [ "$APP_MODE" != skip ] && [ -d "$REPO/app/node_modules" ]; then
    check_parent "$APP_DEST"
  fi
  if [ -n "$PROBLEMS" ]; then
    echo "install: fix the problems above and run it again; nothing was written" >&2
    return 1
  fi
}

file_hash() {
  shasum -a 256 < "$1" 2>/dev/null | cut -d' ' -f1
}

manifest_get() {
  awk -v k="$1" '$1 == k { print $2 }' "$AGY_MANIFEST" 2>/dev/null
}

manifest_set() {
  local tmp
  tmp=$(mktemp "$AGY_MANIFEST.XXXXXX") || return 1
  if ! { awk -v k="$1" '$1 != k' "$AGY_MANIFEST" 2>/dev/null; printf '%s %s\n' "$1" "$2"; } > "$tmp" || ! mv -f "$tmp" "$AGY_MANIFEST"; then
    rm -f "$tmp"
    return 1
  fi
}

install_managed() {
  local label=$1 dest=$2 mode=$3 tmp new cur
  shift 3
  tmp=$(mktemp "$dest.XXXXXX") || return 1
  if ! "$@" > "$tmp" || ! chmod "$mode" "$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  new=$(file_hash "$tmp")
  if [ -L "$dest" ] || [ -e "$dest" ]; then
    cur=$(file_hash "$dest")
    if [ -L "$dest" ] || { [ "$cur" != "$new" ] && [ "$cur" != "$(manifest_get "$label")" ]; }; then
      echo "install: skip $dest (not installed by this script or edited; delete it to reinstall)" >&2
      rm -f "$tmp"
      return 1
    fi
    if [ "$cur" = "$new" ]; then
      rm -f "$tmp"
      chmod "$mode" "$dest" && manifest_set "$label" "$new"
      return
    fi
  fi
  mv -f "$tmp" "$dest" || { rm -f "$tmp"; return 1; }
  manifest_set "$label" "$new"
}

install_agy_scripts() {
  local rc=0
  mkdir -p "$AGY_SHARE" || return 1
  install_managed child-guard.sh "$AGY_SHARE/child-guard.sh" 755 cat "$REPO/agy/child-guard.sh" || rc=1
  install_managed coordinator-guard.sh "$AGY_SHARE/coordinator-guard.sh" 755 cat "$REPO/agy/coordinator-guard.sh" || rc=1
  install_managed role-hook.sh "$AGY_SHARE/role-hook.sh" 755 sed "s|@IMPL_BIN@|$(role_hook_impl_path "$REPO/bin/impl")|" "$REPO/agy/role-hook.sh" || rc=1
  return "$rc"
}

agy_subset_hash() {
  jq -S -c 'with_entries(select(.key | startswith("ai-impl-")))' 2>/dev/null | shasum -a 256 | cut -d' ' -f1
}

write_hooks_atomic() {
  local content=$1 tmp
  mkdir -p "$(dirname "$AGY_HOOKS")"
  tmp=$(mktemp "$AGY_HOOKS.XXXXXX") || return 1
  if ! printf '%s\n' "$content" > "$tmp" || ! chmod 644 "$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  if [ -f "$AGY_HOOKS" ] && [ ! -L "$AGY_HOOKS" ] && cmp -s "$tmp" "$AGY_HOOKS"; then
    rm -f "$tmp"
    chmod 644 "$AGY_HOOKS"
    return 0
  fi
  mv -f "$tmp" "$AGY_HOOKS" || { rm -f "$tmp"; return 1; }
}

install_agy_hooks() {
  local want want_hash cur_subset cur_full known merged rc=0
  install_agy_scripts || rc=1
  if ! command -v jq >/dev/null 2>&1; then
    echo "install: jq not found; cannot write $AGY_HOOKS" >&2
    return 1
  fi
  want=$(agy_hooks_json) || want=""
  if ! jq -e 'type == "object"' <<< "$want" >/dev/null 2>&1; then
    echo "install: cannot render $REPO/agy/hooks.json" >&2
    return 1
  fi
  want_hash=$(agy_subset_hash <<< "$want") || return 1
  if [ -L "$AGY_HOOKS" ]; then
    echo "install: skip $AGY_HOOKS (not installed by this script or edited; delete it to reinstall)" >&2
    return 1
  fi
  if [ -e "$AGY_HOOKS" ]; then
    if ! jq -e 'type == "object"' "$AGY_HOOKS" >/dev/null 2>&1; then
      echo "install: skip $AGY_HOOKS (not a JSON object)" >&2
      return 1
    fi
    if jq -e 'keys | any(startswith("ai-impl-"))' "$AGY_HOOKS" >/dev/null 2>&1; then
      cur_subset=$(agy_subset_hash < "$AGY_HOOKS") || return 1
      cur_full=$(file_hash "$AGY_HOOKS") || return 1
      known=$(manifest_get hooks.json)
      if [ "$cur_subset" != "$want_hash" ] && { [ -z "$known" ] || { [ "$cur_subset" != "$known" ] && [ "$cur_full" != "$known" ]; }; }; then
        echo "install: skip $AGY_HOOKS (not installed by this script or edited; delete it to reinstall)" >&2
        return 1
      fi
    fi
    merged=$(jq --argjson want "$want" 'with_entries(select(.key | startswith("ai-impl-") | not)) + $want' "$AGY_HOOKS") || return 1
  else
    merged=$want
  fi
  write_hooks_atomic "$merged" || return 1
  manifest_set hooks.json "$want_hash" || return 1
  return "$rc"
}

link() {
  local rel=$1 linkpath=$2 target="$REPO/$1" current
  if [ -L "$linkpath" ]; then
    current=$(readlink "$linkpath")
    [ "$current" != "$target" ] || return 0
    if links_into_repo "$linkpath"; then
      :
    elif links_into_missing_checkout "$linkpath" "$rel"; then
      echo "install: warning: $linkpath pointed into a missing checkout ($current); relinked it to $target" >&2
    else
      echo "install: skip $linkpath (links to $current)" >&2
      SKIPPED=1
      return 0
    fi
    rm -f "$linkpath"
  elif [ -e "$linkpath" ]; then
    echo "install: skip $linkpath (real file exists)" >&2
    SKIPPED=1
    return 0
  fi
  mkdir -p "$(dirname "$linkpath")"
  ln -s "$target" "$linkpath"
}

remove_old_links() {
  local path
  for path in "${OLD_LINKS[@]}"; do
    if links_into_repo "$path"; then
      rm -f "$path"
    fi
  done
}

app_running() {
  local line
  while IFS= read -r line; do
    case $line in
      *"$APP_DEST/Contents/MacOS/"*) return 0 ;;
    esac
  done < <(ps -axo command= 2>/dev/null)
  return 1
}

whole_number() {
  case $1 in
    ''|*[!0-9]*) return 1 ;;
  esac
}

asar_build_info() {
  local asar="$APP_DEST/Contents/Resources/app.asar" header_size json_size entry offset size
  [ -f "$asar" ] || return 1
  header_size=$(od -An -tu4 -j4 -N4 "$asar" | tr -d ' ')
  json_size=$(od -An -tu4 -j12 -N4 "$asar" | tr -d ' ')
  whole_number "$header_size" && whole_number "$json_size" || return 1
  entry=$(head -c $((16 + json_size)) "$asar" | tail -c +17 |
    jq -r '.files.dist.files["build-info.json"] | "\(.offset | tonumber) \(.size | tonumber)"' 2>/dev/null) || return 1
  offset=${entry% *}
  size=${entry#* }
  whole_number "$offset" && whole_number "$size" || return 1
  tail -c +$((8 + header_size + offset + 1)) "$asar" | head -c "$size"
}

app_is_current() {
  local built head
  built=$(asar_build_info 2>/dev/null | jq -r '.commit | strings' 2>/dev/null) || return 1
  head=$(git -C "$REPO" -c core.fsmonitor=false -c core.hooksPath=/dev/null rev-parse HEAD 2>/dev/null) || return 1
  [ -n "$built" ] && [ "$built" = "$head" ]
}

install_desktop_app() {
  if [ "$APP_MODE" = skip ]; then
    echo "install: skipped the desktop app (--no-app)"
    return 0
  fi
  if [ ! -d "$REPO/app/node_modules" ]; then
    echo "install: skipped the desktop app (run npm --prefix app ci first)"
    [ "$APP_MODE" != force ]
    return
  fi
  if [ "$APP_MODE" = auto ] && app_is_current; then
    echo "install: the desktop app is up to date (use --app to rebuild it)"
    return 0
  fi
  if app_running; then
    echo "install: skip the desktop app; it is running from $APP_DEST" >&2
    echo "install: quit it (Cmd-Q in the app), then run ./install.sh again" >&2
    return 1
  fi
  npm --prefix "$REPO/app" run package && npm --prefix "$REPO/app" run install-app
}

uninstall_link() {
  local path=$1
  if [ -L "$path" ]; then
    if links_into_repo "$path"; then
      rm -f "$path"
      echo "uninstall: removed $path"
    else
      echo "uninstall: keep $path (links to $(readlink "$path"))" >&2
      SKIPPED=1
    fi
  elif [ -e "$path" ]; then
    echo "uninstall: keep $path (not a link)" >&2
    SKIPPED=1
  fi
}

uninstall_managed() {
  local label=$1 dest=$2 known
  [ -e "$dest" ] || [ -L "$dest" ] || return 0
  known=$(manifest_get "$label")
  if [ ! -L "$dest" ] && [ -f "$dest" ] && [ -n "$known" ] && [ "$(file_hash "$dest")" = "$known" ]; then
    rm -f "$dest"
    echo "uninstall: removed $dest"
    return 0
  fi
  return 1
}

uninstall_agy_hooks() {
  local keys known cur_subset cur_full rest
  [ -e "$AGY_HOOKS" ] || [ -L "$AGY_HOOKS" ] || return 0
  if [ ! -L "$AGY_HOOKS" ] && [ -f "$AGY_HOOKS" ] && command -v jq >/dev/null 2>&1 &&
    jq -e 'type == "object"' "$AGY_HOOKS" >/dev/null 2>&1; then
    if jq -e 'keys | any(startswith("ai-impl-")) | not' "$AGY_HOOKS" >/dev/null 2>&1; then
      return 0
    fi
    known=$(manifest_get hooks.json)
    cur_subset=$(agy_subset_hash < "$AGY_HOOKS") || cur_subset=""
    cur_full=$(file_hash "$AGY_HOOKS") || cur_full=""
    if [ -n "$known" ] && { [ "$cur_subset" = "$known" ] || [ "$cur_full" = "$known" ]; }; then
      rest=$(jq 'with_entries(select(.key | startswith("ai-impl-") | not))' "$AGY_HOOKS") || rest=""
      if [ -n "$rest" ]; then
        if jq -e 'length == 0' <<< "$rest" >/dev/null 2>&1; then
          rm -f "$AGY_HOOKS"
          echo "uninstall: removed $AGY_HOOKS"
          return 0
        fi
        if write_hooks_atomic "$rest"; then
          echo "uninstall: removed ai-impl hooks from $AGY_HOOKS"
          return 0
        fi
      fi
    fi
  fi
  keys=$(jq -r 'keys | join(", ")' "$REPO/agy/hooks.json" 2>/dev/null) || keys="the ai-impl-* keys"
  echo "uninstall: keep $AGY_HOOKS (edited or not installed by this script)" >&2
  echo "uninstall: remove these keys from it by hand: $keys" >&2
  SKIPPED=1
}

uninstall_agy() {
  local name
  for name in "${AGY_SCRIPTS[@]}"; do
    if ! uninstall_managed "$name" "$AGY_SHARE/$name"; then
      echo "uninstall: keep $AGY_SHARE/$name (edited or not installed by this script)" >&2
      SKIPPED=1
    fi
  done
  uninstall_agy_hooks
  rm -f "$AGY_MANIFEST"
  rmdir "$AGY_SHARE" 2>/dev/null || true
  rmdir "$(dirname "$AGY_SHARE")" 2>/dev/null || true
}

uninstall_app() {
  [ -e "$APP_DEST" ] || [ -L "$APP_DEST" ] || return 0
  if app_running; then
    echo "uninstall: keep $APP_DEST; it is running" >&2
    echo "uninstall: quit it (Cmd-Q in the app), then run ./install.sh --uninstall --app again" >&2
    SKIPPED=1
    return 0
  fi
  rm -rf "$APP_DEST"
  echo "uninstall: removed $APP_DEST"
}

uninstall() {
  local path
  for path in "${LINK_PATHS[@]}"; do
    uninstall_link "$path"
  done
  remove_old_links
  uninstall_agy
  if [ "$APP_MODE" = force ]; then
    uninstall_app
  fi
}

if [ "$MODE" = uninstall ]; then
  check_newlines "$REPO" "$HOME" || exit 2
  uninstall
  exit "$SKIPPED"
fi

preflight || exit 2
remove_old_links
for i in "${!LINK_PATHS[@]}"; do
  link "${LINK_SOURCES[$i]}" "${LINK_PATHS[$i]}"
done
install_agy_hooks || SKIPPED=1
install_desktop_app || SKIPPED=1

exit "$SKIPPED"
