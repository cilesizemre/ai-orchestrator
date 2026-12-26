#!/bin/bash

LG_CANARY=sk-canary0123456789abcdef

lg_cmd() {
  "$IMPL" logs "$@" >"$TEST_TMP/lg.out" 2>"$TEST_TMP/lg.err"
}

lg_has() {
  grep -qxF -- "$1" "$TEST_TMP/lg.out" || fail "missing [$1] in: $(cat "$TEST_TMP/lg.out" "$TEST_TMP/lg.err")"
}

lg_lacks() {
  if grep -qF -- "$1" "$TEST_TMP/lg.out"; then fail "unexpected [$1] in: $(cat "$TEST_TMP/lg.out")"; fi
}

lg_mode() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }

lg_tree() {
  find "$STATE" | LC_ALL=C sort
  lg_mode "$STATE"
  lg_mode "$1"
}

lg_lock() { printf '%s\n' "$TEST_TMP/repo/.git/ai-impl.lock"; }

lg_wait() {
  local limit=$1 i=0
  shift
  while ! "$@"; do
    i=$((i + 1))
    [ "$i" -le $((limit * 10)) ] || return 1
    sleep 0.1
  done
}

lg_gone() { ! kill -0 "$1" 2>/dev/null; }

lg_wait_exit() {
  if lg_wait "$2" lg_gone "$1"; then return 0; fi
  kill "$1" 2>/dev/null || true
  return 1
}

lg_stderr_lines() {
  local n
  for n in $(seq 1 25); do printf 'line %s\n' "$n"; done
  printf 'token=%s\n' "$LG_CANARY"
}

lg_failed_stage() {
  local rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_OUTCOME=failed STUB_STDERR=$(lg_stderr_lines)$'\n' impl_run --pick stub:x:low || rc=$?
  assert_eq 5 "$rc" "failed run exit"
  summary_value stage_id "$TEST_TMP/out" >"$TEST_TMP/stage-id"
}

test_logs_failed_round_timeline() {
  local id before
  lg_failed_stage
  id=$(cat "$TEST_TMP/stage-id")
  chmod 755 "$STATE" "$STATE/$id"
  before=$(lg_tree "$STATE/$id")
  lg_cmd "$id" || fail "logs failed: $(cat "$TEST_TMP/lg.err")"
  lg_has "stage_id: $id"
  lg_has "repo: $TEST_TMP/repo"
  lg_has "rounds: 1"
  lg_has "running: no"
  lg_has "round: 1"
  lg_has "backend: stub"
  lg_has "model: stub/x"
  lg_has "effort: low"
  lg_has "status: failed"
  lg_has "provider_status: failed"
  lg_has "disposition: published"
  lg_has "resolved: none"
  lg_has "notes:"
  lg_has "  stub_note: failed"
  lg_has "fallbacks: none"
  lg_has "stderr (last 20 lines):"
  lg_has "  line 8"
  lg_has "  line 25"
  lg_has "  token=[redacted]"
  lg_has "  stub error: failed"
  lg_lacks "line 7"
  lg_lacks "$LG_CANARY"
  lg_has "final_status: failed"
  lg_has "reason: child_failed"
  lg_has "exit_code: 5"
  grep -qE '^started_at: [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$' "$TEST_TMP/lg.out" || fail "started_at: $(cat "$TEST_TMP/lg.out")"
  grep -qE '^ended_at: [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$' "$TEST_TMP/lg.out" || fail "ended_at: $(cat "$TEST_TMP/lg.out")"
  assert_eq "$before" "$(lg_tree "$STATE/$id")" "state changed"
  assert_no_file "$(lg_lock)"
}

test_logs_round_full_and_raw() {
  local id before rc=0
  lg_failed_stage
  id=$(cat "$TEST_TMP/stage-id")
  chmod 755 "$STATE" "$STATE/$id"
  before=$(lg_tree "$STATE/$id")
  lg_cmd "$id" --round 1 || fail "logs --round failed: $(cat "$TEST_TMP/lg.err")"
  lg_has "round: 1"
  lg_has "status: failed"
  lg_has "stderr:"
  lg_has "  line 1"
  lg_has "  line 7"
  lg_has "  token=[redacted]"
  lg_lacks "$LG_CANARY"
  lg_lacks "final_status:"
  lg_cmd "$id" --raw --round 1 || fail "logs --raw failed: $(cat "$TEST_TMP/lg.err")"
  assert_eq "WARNING: raw logs may hold secrets" "$(head -n 1 "$TEST_TMP/lg.out")" "raw first line"
  lg_has "--- $STATE/$id/round-1/stderr.log"
  lg_has "token=$LG_CANARY"
  lg_has "stub error: failed"
  lg_has "--- $STATE/$id/round-1/child.out"
  lg_has "stub child ran"
  lg_cmd "$id" --raw || rc=$?
  assert_eq 2 "$rc" "raw without round"
  grep -qF -- "--raw needs --round" "$TEST_TMP/lg.err" || fail "raw message: $(cat "$TEST_TMP/lg.err")"
  assert_eq "$before" "$(lg_tree "$STATE/$id")" "state changed"
  assert_no_file "$(lg_lock)"
}

test_logs_unknown_round_and_stage() {
  local id rc=0
  lg_failed_stage
  id=$(cat "$TEST_TMP/stage-id")
  lg_cmd "$id" --round 2 || rc=$?
  assert_eq 2 "$rc" "unknown round exit"
  grep -qF "no round 2 for stage $id" "$TEST_TMP/lg.err" || fail "round message: $(cat "$TEST_TMP/lg.err")"
  rc=0
  lg_cmd "$id" --round x || rc=$?
  assert_eq 2 "$rc" "bad round exit"
  rc=0
  lg_cmd st-nope || rc=$?
  assert_eq 2 "$rc" "unknown stage exit"
  grep -qF "no impl state for stage st-nope" "$TEST_TMP/lg.err" || fail "stage message: $(cat "$TEST_TMP/lg.err")"
}

test_logs_follow_without_running_round() {
  local id pid rc=0
  lg_failed_stage
  id=$(cat "$TEST_TMP/stage-id")
  "$IMPL" logs "$id" --follow >"$TEST_TMP/lg.out" 2>"$TEST_TMP/lg.err" &
  pid=$!
  lg_wait_exit "$pid" 5 || fail "follow did not return"
  wait "$pid" || rc=$?
  assert_eq 0 "$rc" "follow exit: $(cat "$TEST_TMP/lg.err")"
  lg_has "running: no"
  lg_has "final_status: failed"
  lg_lacks "--- following"
}

lg_child_script() {
  printf '%s\n' \
    'printf "early\n" >>"$RDIR/stderr.log"' \
    'n=0; while [ ! -f "$TEST_TMP/go" ] && [ "$n" -lt 300 ]; do sleep 0.1; n=$((n + 1)); done' \
    'printf "late token=%s\n" "'"$LG_CANARY"'" >>"$RDIR/stderr.log"' \
    'sleep 3'
}

lg_round_started() {
  grep -qx early "$STATE"/*/round-1/stderr.log 2>/dev/null &&
    grep -q '^stage st-' "$(lg_lock)/owner" 2>/dev/null
}

lg_following() { grep -q '^--- following round 1' "$TEST_TMP/lg.out" 2>/dev/null; }

lg_stop() {
  local message=$1
  shift
  kill "$@" 2>/dev/null || true
  fail "$message"
}

test_logs_follow_running_round() {
  local id run_pid follow_pid rc=0
  impl_env
  make_repo "$TEST_TMP/repo"
  STUB_OUTCOME=failed STUB_RUN=$(lg_child_script) impl_run --pick stub:x:low &
  run_pid=$!
  if ! lg_wait 30 lg_round_started; then lg_stop "round did not start" "$run_pid"; fi
  id=$(basename "$(only_stage)")
  "$IMPL" logs "$id" --follow >"$TEST_TMP/lg.out" 2>"$TEST_TMP/lg.err" &
  follow_pid=$!
  if ! lg_wait 10 lg_following; then
    lg_stop "follow did not start: $(cat "$TEST_TMP/lg.out" "$TEST_TMP/lg.err")" "$run_pid" "$follow_pid"
  fi
  touch "$TEST_TMP/go"
  if ! lg_wait_exit "$follow_pid" 30; then lg_stop "follow did not end" "$run_pid"; fi
  wait "$follow_pid" || rc=$?
  assert_eq 0 "$rc" "follow exit: $(cat "$TEST_TMP/lg.err")"
  if ! lg_wait_exit "$run_pid" 30; then fail "run did not end"; fi
  rc=0
  wait "$run_pid" || rc=$?
  assert_eq 5 "$rc" "run exit: $(cat "$TEST_TMP/err")"
  assert_file "$STATE/$id/round-1/outcome"
  lg_has "running: yes"
  lg_has "status: running"
  grep -qxF "started_at: $(cat "$STATE/$id/round-1/started_at")" "$TEST_TMP/lg.out" || fail "started_at: $(cat "$TEST_TMP/lg.out")"
  lg_has "ended_at: unknown"
  assert_eq 1 "$(grep -cxF '  early' "$TEST_TMP/lg.out")" "early shown once"
  lg_has "  late token=[redacted]"
  lg_lacks "$LG_CANARY"
  assert_eq "round 1 ended with status: failed" "$(tail -n 1 "$TEST_TMP/lg.out")" "last line"
}
