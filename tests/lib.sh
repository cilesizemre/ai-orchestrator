#!/bin/bash

fail() {
  echo "$*" >&2
  exit 1
}

assert_eq() {
  [ "$1" = "$2" ] || fail "${3:-assert_eq}: expected [$1], got [$2]"
}

assert_file() {
  [ -f "$1" ] || fail "assert_file: missing $1"
}

assert_no_file() {
  [ ! -e "$1" ] && [ ! -L "$1" ] || fail "assert_no_file: exists $1"
}

assert_link() {
  [ -L "$1" ] || fail "assert_link: not a link $1"
  [ "$(readlink "$1")" = "$2" ] || fail "assert_link: $1 -> $(readlink "$1"), expected $2"
}

impl_env() {
  IMPL="$REPO/bin/impl"
  IMPL_ADAPTER_DIR="$TEST_TMP/adapters"
  AI_IMPL_CHAIN=stub
  STATE="$HOME/.local/state/ai-impl"
  export IMPL IMPL_ADAPTER_DIR AI_IMPL_CHAIN STATE
  mkdir -p "$IMPL_ADAPTER_DIR" "$HOME/.config/deepseek-impl"
  cp "$REPO/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/stub.sh"
  cp "$REPO/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/stub1.sh"
  cp "$REPO/tests/stub-adapter.sh" "$IMPL_ADAPTER_DIR/stub2.sh"
  printf '%s\n' "${1:-$TEST_TMP}" >"$HOME/.config/deepseek-impl/roots"
  printf 'Do the task.\n' >"$TEST_TMP/prompt.md"
}

impl_run() {
  "$IMPL" run "$TEST_TMP/prompt.md" --repo "${RUN_REPO:-$TEST_TMP/repo}" "$@" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
}

only_stage() {
  local dirs
  dirs=$(ls "$STATE")
  [ "$(printf '%s\n' "$dirs" | wc -l | tr -d ' ')" = 1 ] || fail "expected one stage, got: $dirs"
  printf '%s\n' "$STATE/$dirs"
}

summary_value() {
  awk -v k="$1: " 'index($0, k) == 1 { print substr($0, length(k) + 1); exit }' "$2"
}

git_probe_lines() {
  printf '%s\n' \
    'git config --get core.hooksPath >"$out/git-hooks"' \
    'git config --get core.fsmonitor >"$out/git-fsmonitor"'
}

assert_child_git_env() {
  local out=$1
  assert_eq /dev/null "$(cat "$out/git-hooks")" "child core.hooksPath"
  assert_eq false "$(cat "$out/git-fsmonitor")" "child core.fsmonitor"
  grep -qx 'GIT_CONFIG_NOSYSTEM=1' "$out/env" || fail "GIT_CONFIG_NOSYSTEM missing in child env"
  grep -qx 'GIT_TERMINAL_PROMPT=0' "$out/env" || fail "GIT_TERMINAL_PROMPT missing in child env"
  if grep -q '^GIT_DIR=' "$out/env"; then fail "caller GIT_DIR reached the child"; fi
}

plant_python_modules() {
  local dir=$1 module
  shift
  mkdir -p "$dir"
  for module in "$@"; do
    printf "open(__file__ + '.ran', 'w').close()\n" >"$dir/$module.py"
  done
}

make_repo() {
  local dir="$1"
  mkdir -p "$dir"
  git -C "$dir" -c init.defaultBranch=main init -q
  echo init >"$dir/README"
  git -C "$dir" add README
  git -C "$dir" -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false \
    commit -q -m init
}

fb_env() {
  impl_env
  AI_IMPL_CHAIN=stub1,stub2
  export AI_IMPL_CHAIN
  make_repo "${1:-$TEST_TMP/repo}"
}

fb_run() {
  impl_run --pick stub1:a:low --pick stub2:b:low
}

fb_resume() {
  "$IMPL" resume "$1" "$TEST_TMP/feedback.md" "${@:2}" >"$TEST_TMP/out2" 2>"$TEST_TMP/err2"
}

commit_all() {
  git -C "$1" add -A
  git -C "$1" -c user.name=test -c user.email=test@example.com -c commit.gpgsign=false commit -q -m "$2"
}

lock_host() { PROG=impl IMPL_HOME=$REPO bash -c '. "$IMPL_HOME/lib/core-lib.sh"; lock_host'; }
