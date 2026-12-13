#!/bin/bash
set -euo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO="$(dirname "$TESTS_DIR")"
TEST_OS="$(uname -s)"
TIMEOUT="${TEST_TIMEOUT:-180}"
JOBS=1
FILTER=""
export REPO

usage_error() {
  echo "run.sh: $1" >&2
  echo "usage: tests/run.sh [-j N] [filter]" >&2
  exit 2
}

positive_int() {
  case $1 in ''|*[!0-9]*|0*) return 1 ;; esac
}

while [ $# -gt 0 ]; do
  case $1 in
    -j) [ $# -ge 2 ] || usage_error "-j needs a number"; JOBS=$2; shift 2 ;;
    -j*) JOBS=${1#-j}; shift ;;
    *) [ -z "$FILTER" ] || usage_error "only one filter is allowed"; FILTER=$1; shift ;;
  esac
done
positive_int "$JOBS" || usage_error "bad -j value: $JOBS"
positive_int "$TIMEOUT" || usage_error "bad TEST_TIMEOUT: $TIMEOUT"

kill_group() {
  kill -TERM -- "-$1" 2>/dev/null || true
  kill -CONT -- "-$1" 2>/dev/null || true
}

watchdog() {
  sleep "$TIMEOUT"
  : >"$2"
  kill_group "$1"
  sleep 2
  kill -KILL -- "-$1" 2>/dev/null || true
}

run_test() {
  local name=$1 rc pid wd flag err
  TEST_TMP="$(cd "$(mktemp -d)" && pwd -P)"
  HOME="$TEST_TMP/home"
  mkdir -p "$HOME"
  export HOME TEST_TMP
  unset AI_COORDINATOR AI_COORDINATOR_MODEL AI_COORDINATOR_EFFORT AI_IMPL_CHAIN AI_IMPL_LIMITS AI_DRY_RUN AI_IMPL_CHILD AI_IMPL_SETTINGS AI_PLAN_FILE CATALOG_FILE AI_ORCHESTRATOR_STATE_ROOT AI_ORCHESTRATOR_ROOTS_FILE AI_PROFILES_FILE CLAUDE_CONFIG_DIR CODEX_HOME IMPL_ADAPTER_DIR
  unset AI_IMPL_ROUTES_JSON AI_COORDINATOR_SUBSCRIPTION_ID AI_ORCHESTRATOR_DATA_DIR IMPL_ROUND_TIMEOUT
  err="$TEST_TMP/.stderr"
  flag="$TEST_TMP/.timeout"
  set -m
  { (set -e; cd "$TEST_TMP"; "$name") </dev/null >/dev/null 2>"$err" & } 2>/dev/null
  pid=$!
  CURRENT_TEST=$pid
  { watchdog "$pid" "$flag" </dev/null >/dev/null 2>&1 & } 2>/dev/null
  wd=$!
  set +m
  CURRENT_WATCHDOG=$wd
  rc=0
  wait "$pid" 2>/dev/null || rc=$?
  kill -TERM -- "-$wd" 2>/dev/null || true
  wait "$wd" 2>/dev/null || true
  CURRENT_TEST=""
  CURRENT_WATCHDOG=""
  if [ -e "$flag" ]; then
    echo "FAIL $name: timeout"
    rc=1
  elif [ "$rc" -eq 0 ]; then
    echo "PASS $name"
  else
    echo "FAIL $name: $(tail -n 1 "$err" | grep . || echo "exit $rc")"
  fi
  rm -rf "$TEST_TMP"
  [ "$rc" -eq 0 ]
}

stop_file() {
  [ -z "$CURRENT_WATCHDOG" ] || kill -TERM -- "-$CURRENT_WATCHDOG" 2>/dev/null || true
  [ -z "$CURRENT_TEST" ] || kill_group "$CURRENT_TEST"
  exit 130
}

# shellcheck disable=SC1090,SC1091
run_file() {
  local file="$1" name failed=0
  CURRENT_TEST=""
  CURRENT_WATCHDOG=""
  trap stop_file INT TERM
  set +e
  source "$TESTS_DIR/lib.sh"
  source "$file"
  for name in $(compgen -A function test_); do
    case "$name" in *"$FILTER"*) ;; *) continue ;; esac
    if [[ "$name" == test_install_app_* && "$TEST_OS" != Darwin ]]; then
      echo "SKIP $name (requires macOS ditto)"
      continue
    fi
    run_test "$name" || failed=1
  done
  return "$failed"
}

FILES=()
for file in "$TESTS_DIR"/test_*.sh; do
  [ -e "$file" ] && FILES+=("$file")
done

JOB_PIDS=()
OUT_DIR=""

stop_jobs() {
  local pid
  for pid in ${JOB_PIDS[@]+"${JOB_PIDS[@]}"}; do
    kill -TERM "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
  [ -z "$OUT_DIR" ] || rm -rf "$OUT_DIR"
  exit 130
}

file_job() {
  local rc=0
  run_file "${FILES[$1]}" || rc=$?
  echo "$rc" >"$OUT_DIR/$1.tmp"
  mv "$OUT_DIR/$1.tmp" "$OUT_DIR/$1.rc"
}

running_jobs() {
  local i=0 n=0
  while [ "$i" -lt "$1" ]; do
    [ -e "$OUT_DIR/$i.rc" ] || n=$((n + 1))
    i=$((i + 1))
  done
  echo "$n"
}

print_lines() {
  local out=$1 from=$2 to=$3
  [ "$to" = '$' ] || [ "$to" -ge "$from" ] || return 0
  sed -n "${from},${to}p" "$out"
}

run_files() {
  local count=${#FILES[@]} started=0 next=0 printed=0 lines out status=0
  OUT_DIR=$(mktemp -d)
  trap stop_jobs INT TERM
  while [ "$next" -lt "$count" ]; do
    if [ "$started" -lt "$count" ] && [ "$(running_jobs "$started")" -lt "$JOBS" ]; then
      file_job "$started" </dev/null >"$OUT_DIR/$started.out" 2>&1 &
      JOB_PIDS+=("$!")
      started=$((started + 1))
      continue
    fi
    out="$OUT_DIR/$next.out"
    if ! kill -0 "${JOB_PIDS[$next]}" 2>/dev/null && [ ! -e "$OUT_DIR/$next.rc" ]; then
      echo "FAIL $(basename "${FILES[$next]}"): stopped before it finished" >>"$out"
      echo 1 >"$OUT_DIR/$next.rc"
    fi
    if [ -e "$OUT_DIR/$next.rc" ]; then
      print_lines "$out" $((printed + 1)) '$'
      [ "$(cat "$OUT_DIR/$next.rc")" -eq 0 ] || status=1
      next=$((next + 1))
      printed=0
      continue
    fi
    lines=$(wc -l <"$out" | tr -d ' ')
    print_lines "$out" $((printed + 1)) "$lines"
    printed=$lines
    sleep 0.1
  done
  wait 2>/dev/null || true
  trap - INT TERM
  rm -rf "$OUT_DIR"
  return "$status"
}

status=0
run_files || status=$?
exit "$status"
