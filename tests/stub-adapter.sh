# shellcheck shell=bash disable=SC2034

STUB_NAME=$(basename "${BASH_SOURCE[0]}" .sh)
STUB_KEY=$(printf '%s' "$STUB_NAME" | tr '[:lower:]-' '[:upper:]_')
STUB_QUOTA_PATTERN='429|rate.?limit|quota'
STUB_RESUMED=""
STUB_CHECKED=""

stub_var() {
  local own="STUB_${STUB_KEY}_$1" shared="STUB_$1"
  if [ -n "${!own+x}" ]; then
    printf '%s' "${!own}"
  elif [ -n "${!shared+x}" ]; then
    printf '%s' "${!shared}"
  else
    printf '%s' "${2:-}"
  fi
}

adapter_check() {
  STUB_CHECKED=yes
  echo "stub: ready"
  return "$(stub_var CHECK_RC 0)"
}

stub_nearest_variant() {
  local variants=$1 want v r best="" lower=""
  want=$(effort_rank "$2") || return 1
  for v in $variants; do
    r=$(effort_rank "$v") || continue
    if [ "$r" -ge "$want" ]; then
      if [ -z "$best" ] || [ "$r" -lt "$best" ]; then best=$r; fi
    elif [ -z "$lower" ] || [ "$r" -gt "$lower" ]; then
      lower=$r
    fi
  done
  best=${best:-$lower}
  [ -n "$best" ] || return 0
  effort_name "$best"
}

adapter_resolve() {
  local rc variants
  rc=$(stub_var RESOLVE_RC 0)
  if [ "$rc" != 0 ]; then
    echo "stub: cannot resolve $1" >&2
    return "$rc"
  fi
  A_MODEL=$(stub_var MODEL "stub/$1")
  variants=$(stub_var VARIANTS)
  if [ -n "$variants" ]; then
    A_EFFORT_APPLIED=$(stub_nearest_variant "$variants" "$2")
  else
    A_EFFORT_APPLIED=$(stub_var APPLIED "$2")
  fi
  A_EFFORT_KIND=$(stub_var KIND known)
  A_EFFORT_NOTE="stub effort $2"
}

adapter_quota_precheck() {
  local rc out
  rc=$(stub_var PRECHECK 0)
  out=$(stub_var PRECHECK_OUT)
  if [ "$(stub_var PRECHECK_NEEDS_CHECK)" = 1 ] && [ "$STUB_CHECKED" != yes ]; then
    echo "stub: check state lost"
    return 2
  fi
  if [ -n "$out" ]; then echo "$out"; elif [ "$rc" = 9 ]; then echo "quota: exhausted, resets soon"; fi
  return "$rc"
}

adapter_precheck_reads_quota() {
  [ "$(stub_var PRECHECK_LIVE 0)" = 1 ]
}

stub_write_files() {
  local item path writes items=()
  writes=$(stub_var WRITES)
  [ -n "$writes" ] || return 0
  IFS=';' read -r -a items <<<"$writes"
  for item in ${items[@]+"${items[@]}"}; do
    path=${item%%=*}
    mkdir -p "$(dirname "$REPO/$path")"
    printf '%s\n' "${item#*=}" >"$REPO/$path"
  done
}

stub_capture() {
  local tag=$1 path
  path=$(stub_var CAPTURE)
  [ -n "$path" ] || return 0
  if [ -f "$REPO/$path" ]; then
    cp "$REPO/$path" "$TEST_TMP/capture-$tag"
  else
    echo "(missing)" >"$TEST_TMP/capture-$tag"
  fi
}

stub_run_command() {
  local cmd
  cmd=$(stub_var RUN)
  [ -n "$cmd" ] || return 0
  (cd "$REPO" && eval "$cmd")
}

adapter_run() {
  local rdir=$1 session=${2:-} tag outcome
  tag="$STUB_NAME-round${rdir##*/round-}"
  printf '%s' "$session" >"$TEST_TMP/stub-resume-arg"
  printf '%s' "$session" >"$TEST_TMP/resume-$tag"
  cp "$rdir/prompt.md" "$TEST_TMP/prompt-$tag.md"
  STUB_RESUMED=$session
  if [ "$(stub_var SECRET)" = missing ]; then
    echo "stub secret missing" >"$rdir/stderr.log"
    : >"$rdir/child.out"
    CHILD_RC=4
    O_EXIT_HINT=4
    return 0
  fi
  stub_capture "$tag"
  (
    umask "$USER_UMASK"
    stub_write_files
    stub_run_command
  )
  echo "stub child ran" >"$rdir/child.out"
  stub_var STDERR >"$rdir/stderr.log"
  CHILD_RC=0
  outcome=$(stub_var OUTCOME ok)
  case $outcome in
    failed|quota)
      CHILD_RC=1
      echo "stub error: $outcome" >>"$rdir/stderr.log"
      ;;
  esac
}

adapter_parse() {
  local rdir=$1 outcome failed=0 text extra
  STUB_RESUMED=$(cat "$rdir/resume" 2>/dev/null || true)
  outcome=$(stub_var OUTCOME ok)
  O_SESSION=$(stub_var SESSION stub-session-1)
  if [ -n "$STUB_RESUMED" ]; then O_SESSION=$(stub_var RESUME_SESSION "$STUB_RESUMED"); fi
  O_MODELS=stub/model
  O_FOREIGN=0
  O_INCOMPLETE=$(stub_var INCOMPLETE 0)
  O_REPORT=$(stub_var REPORT "stub report")
  O_NOTES="stub_note: $outcome"
  extra=$(stub_var NOTES)
  if [ -n "$extra" ]; then
    O_NOTES=$(printf '%s\n%b' "$O_NOTES" "$extra")
  fi
  case $outcome in
    failed|quota) failed=1 ;;
    foreign) O_MODELS=other/model; O_FOREIGN=1 ;;
  esac
  if [ "$(stub_var FOREIGN)" = 1 ]; then O_MODELS=other/model; O_FOREIGN=1; fi
  if [ "$(stub_var SECRET)" = missing ]; then
    O_STATUS=failed
    O_NOTES="stub_note: secret missing"
    return 0
  fi
  text=$(printf '%s\n%s' "$O_REPORT" "$(cat "$rdir/stderr.log")")
  if quota_from_failure "$failed" "$text" "$STUB_QUOTA_PATTERN"; then
    O_STATUS=quota
  elif [ "$failed" = 1 ]; then
    O_STATUS=failed
  else
    O_STATUS=ok
  fi
}
