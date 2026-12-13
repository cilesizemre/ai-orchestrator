#!/bin/bash

sig_child_script() {
  cat >"$TEST_TMP/child.sh" <<EOF
#!/bin/sh
$1
echo child > child.txt
echo \$\$ > "$TEST_TMP/child.pid"
exec sleep 30
EOF
  chmod +x "$TEST_TMP/child.sh"
  export STUB_RUN="$TEST_TMP/child.sh"
}

sig_start_impl() {
  python3 -c 'import os, signal, sys; signal.signal(signal.SIGINT, signal.SIG_DFL); os.setpgid(0, 0); os.execvp(sys.argv[1], sys.argv[1:])' \
    "$IMPL" run "$TEST_TMP/prompt.md" --repo "$TEST_TMP/repo" --pick stub:a:low >"$TEST_TMP/out" 2>"$TEST_TMP/err" &
  SIG_IMPL=$!
  workspace_wait_file "$TEST_TMP/child.pid"
  SIG_CHILD=$(cat "$TEST_TMP/child.pid")
}

workspace_wait_file() {
  local i
  for ((i = 0; i < 200; i++)); do
    [ ! -s "$1" ] || return 0
    sleep 0.05
  done
  fail "timed out waiting for $1"
}

sig_wait_impl() {
  local watchdog start
  start=$SECONDS
  ( sleep "$1"; kill -KILL "$SIG_IMPL" 2>/dev/null ) &
  watchdog=$!
  SIG_RC=0
  wait "$SIG_IMPL" || SIG_RC=$?
  SIG_TOOK=$((SECONDS - start))
  kill "$watchdog" 2>/dev/null || true
  wait "$watchdog" 2>/dev/null || true
}

sig_assert_child_gone() {
  local i
  for ((i = 0; i < ${1:-100}; i++)); do
    kill -0 "$SIG_CHILD" 2>/dev/null || return 0
    sleep 0.05
  done
  fail "child $SIG_CHILD still runs"
}

sig_assert_interrupted() {
  local code=$1 sdir r1
  sdir=$(only_stage)
  r1="$sdir/round-1"
  assert_eq "$code" "$(cat "$r1/exit-code")" "round exit-code"
  assert_eq interrupted "$(cat "$r1/outcome")" "round outcome"
  assert_eq interrupted "$(jq -r .reason "$r1/summary.json")" "round reason"
  assert_eq failed "$(jq -r .status "$r1/summary.json")" "round status"
  [ "$(jq -r .ended_at "$r1/summary.json")" != null ] || fail "no ended_at"
  assert_eq failed "$(jq -r .final_status "$sdir/summary.json")" "stage status"
  assert_eq "$code" "$(jq -r .exit_code "$sdir/summary.json")" "stage exit"
  assert_eq interrupted "$(jq -r .reason "$sdir/summary.json")" "stage reason"
  assert_eq interrupted "$(summary_value reason "$TEST_TMP/out")" "printed reason"
  assert_eq child "$(cat "$sdir/checkout/child.txt")" "kept checkout"
  assert_no_file "$TEST_TMP/repo/child.txt"
  assert_no_file "$TEST_TMP/repo/.git/ai-impl.lock"
  "$IMPL" status "${sdir##*/}" >"$TEST_TMP/status.out" 2>&1 || fail "status: $(cat "$TEST_TMP/status.out")"
  grep -qxF 'workspace: interrupted (kept)' "$TEST_TMP/status.out" || fail "status: $(cat "$TEST_TMP/status.out")"
}

test_signals_term_stops_the_child() {
  impl_env
  make_repo "$TEST_TMP/repo"
  sig_child_script ':'
  sig_start_impl
  kill -TERM "$SIG_IMPL"
  sig_wait_impl 20
  assert_eq 143 "$SIG_RC" "impl exit: $(cat "$TEST_TMP/err")"
  [ "$SIG_TOOK" -le 4 ] || fail "impl took $SIG_TOOK s to stop"
  sig_assert_child_gone
  sig_assert_interrupted 143
}

test_signals_hup_stops_the_child() {
  impl_env
  make_repo "$TEST_TMP/repo"
  sig_child_script ':'
  sig_start_impl
  kill -HUP "$SIG_IMPL"
  sig_wait_impl 20
  assert_eq 129 "$SIG_RC" "impl exit: $(cat "$TEST_TMP/err")"
  sig_assert_child_gone
  sig_assert_interrupted 129
}

test_signals_ctrl_c_stops_the_child() {
  impl_env
  make_repo "$TEST_TMP/repo"
  sig_child_script ':'
  sig_start_impl
  kill -INT -- "-$SIG_IMPL"
  sig_wait_impl 20
  assert_eq 130 "$SIG_RC" "impl exit: $(cat "$TEST_TMP/err")"
  [ "$SIG_TOOK" -le 4 ] || fail "impl took $SIG_TOOK s to stop"
  sig_assert_child_gone
  sig_assert_interrupted 130
}

test_signals_child_that_ignores_term_is_killed() {
  impl_env
  make_repo "$TEST_TMP/repo"
  sig_child_script "trap '' TERM"
  sig_start_impl
  kill -TERM "$SIG_IMPL"
  sig_wait_impl 30
  assert_eq 143 "$SIG_RC" "impl exit: $(cat "$TEST_TMP/err")"
  [ "$SIG_TOOK" -ge 4 ] || fail "impl did not wait for the child: $SIG_TOOK s"
  [ "$SIG_TOOK" -le 15 ] || fail "impl took $SIG_TOOK s to stop"
  sig_assert_child_gone
  sig_assert_interrupted 143
}

test_signals_child_stops_when_impl_is_killed() {
  impl_env
  make_repo "$TEST_TMP/repo"
  sig_child_script ':'
  sig_start_impl
  kill -KILL -- "-$SIG_IMPL"
  wait "$SIG_IMPL" 2>/dev/null || true
  sig_assert_child_gone 300
  assert_no_file "$(only_stage)/round-1/adapter.result"
}

test_signals_child_result_reaches_impl() {
  local sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  STUB_WRITES='a.txt=A' impl_run --pick stub:a:low || fail "run: $(cat "$TEST_TMP/err")"
  sdir=$(only_stage)
  assert_eq 0 "$(cat "$sdir/round-1/exit-code")" "round exit"
  assert_eq A "$(cat "$TEST_TMP/repo/a.txt")" "published"
  STUB_SECRET=missing "$IMPL" resume "${sdir##*/}" "$TEST_TMP/feedback.md" --pick stub:a:low >"$TEST_TMP/out2" 2>"$TEST_TMP/err2" && fail "resume should fail"
  assert_eq 4 "$(cat "$sdir/round-2/exit-code")" "exit hint from the child"
  assert_eq stub-session-1 "$(cat "$sdir/round-2/resume")" "resumed session"
  [ "$(cat "$TEST_TMP/stub-resume-arg")" = stub-session-1 ] || fail "resume arg"
}
