orchestrator_version_number() {
  local home=$1 line=""
  if [ -r "$home/VERSION" ]; then
    IFS= read -r line < "$home/VERSION" || true
    line=${line%$'\r'}
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
  fi
  printf '%s\n' "${line:-unknown}"
}

orchestrator_git_commit() {
  local home=$1 commit=""
  commit=$(git -C "$home" -c core.fsmonitor=false -c core.hooksPath=/dev/null rev-parse --short HEAD 2>/dev/null || true)
  printf '%s\n' "$commit"
}

print_orchestrator_version() {
  local prog=$1 home=$2 ver commit
  ver=$(orchestrator_version_number "$home")
  commit=$(orchestrator_git_commit "$home")
  if [ -n "$commit" ]; then
    printf '%s %s (%s)\n' "$prog" "$ver" "$commit"
  else
    printf '%s %s\n' "$prog" "$ver"
  fi
}
