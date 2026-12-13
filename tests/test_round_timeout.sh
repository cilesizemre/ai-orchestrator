#!/bin/bash

. "$REPO/tests/fake-clis.sh"

test_round_timeout_kills_group_and_keeps_partial_output() {
  local rc=0 sdir rdir started group
  impl_env
  make_repo "$TEST_TMP/repo"
  agy_fake
  agy_install_guard
  cp "$REPO/adapters/agy.sh" "$IMPL_ADAPTER_DIR/agy.sh"
  export AI_IMPL_CHAIN=agy,stub
  cat >"$FAKE_OUT/scenario.sh" <<'EOF'
printf 'partial edit\n' > child.txt
printf '%s\n' '{"event":"init","conversation_id":"11111111-1111-4111-8111-111111111111","init":{"model":"gemini-3.8-flash-low"}}'
printf '%s\n' 'AGY_ERROR: RESOURCE_EXHAUSTED (code 429)' >&2
exec python3 -c 'import os, signal, sys, time
signal.signal(signal.SIGTERM, lambda *_: print("saw TERM", file=sys.stderr, flush=True))
with open(sys.argv[1], "w") as group:
    print(os.getpgrp(), file=group)
time.sleep(20)' "$out/group"
EOF
  started=$SECONDS
  IMPL_ROUND_TIMEOUT=02 impl_run --pick agy:flash:low --pick stub:a:low || rc=$?
  assert_eq 5 "$rc" "impl exit: $(cat "$TEST_TMP/err")"
  [ "$((SECONDS - started))" -le 15 ] || fail "timeout cleanup took over 15 seconds"
  sdir=$(only_stage)
  rdir="$sdir/round-1"
  assert_file "$rdir/adapter.timed-out"
  assert_no_file "$rdir/adapter.result"
  assert_no_file "$sdir/round-2"
  assert_eq child_incomplete "$(summary_value reason "$TEST_TMP/out")" "printed reason"
  jq -e '.status == "failed" and .reason == "child_incomplete" and .disposition == "published" and
    .session == "11111111-1111-4111-8111-111111111111" and
    (.notes | index("ERROR: timed out after 2 seconds") != null)' "$rdir/summary.json" >/dev/null || fail "round summary"
  jq -e '.final_status == "failed" and .reason == "child_incomplete" and .exit_code == 5' "$sdir/summary.json" >/dev/null || fail "stage summary"
  assert_eq 1 "$(cat "$rdir/incomplete")" "incomplete round"
  assert_eq 'partial edit' "$(cat "$TEST_TMP/repo/child.txt")" "partial edit published"
  grep -qxF 'saw TERM' "$rdir/stderr.log" || fail "child did not see TERM"
  group=$(cat "$FAKE_OUT/group")
  if kill -0 -- "-$group" 2>/dev/null; then fail "timed-out process group $group survived"; fi

  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  cat >"$FAKE_OUT/scenario.sh" <<EOF
cat "$REPO/tests/fixtures/agy/stream-resume-ok.jsonl"
exit 0
EOF
  "$IMPL" resume "${sdir##*/}" "$TEST_TMP/feedback.md" --pick agy:flash:low >"$TEST_TMP/out2" 2>"$TEST_TMP/err2" || fail "resume: $(cat "$TEST_TMP/err2")"
  assert_eq 11111111-1111-4111-8111-111111111111 "$(cat "$sdir/round-2/resume")" "continued session"
  assert_eq 11111111-1111-4111-8111-111111111111 "$(awk '/^--conversation$/{getline;print;exit}' "$FAKE_OUT/argv")" "agy resumed session argument"
}

test_round_timeout_stops_watchdog_before_quota_fallback() {
  local first_group sdir
  fb_env
  STUB_STUB1_OUTCOME=quota STUB_STUB1_RUN="python3 -c 'import os; print(os.getpgrp())' > \"$TEST_TMP/first.pgid\"" \
    IMPL_ROUND_TIMEOUT=10 fb_run || fail "run: $(cat "$TEST_TMP/err")"
  sdir=$(only_stage)
  assert_no_file "$sdir/round-1/adapter.timed-out"
  assert_file "$sdir/round-1/adapter.result"
  assert_eq discarded "$(cat "$sdir/round-1/disposition")" "quota work discarded"
  assert_eq published "$(cat "$sdir/round-2/disposition")" "fallback published"
  first_group=$(cat "$TEST_TMP/first.pgid")
  if kill -0 -- "-$first_group" 2>/dev/null; then fail "completed process group $first_group survived"; fi
}

test_round_timeout_retains_work_from_a_foreign_model() {
  local rc=0 sdir
  fb_env
  cat >>"$IMPL_ADAPTER_DIR/stub1.sh" <<'EOF'
adapter_parse() {
  O_STATUS=quota O_FOREIGN=1 O_MODELS=other/model O_SESSION=foreign-session O_TIMED_OUT=1
}
EOF
  STUB_STUB1_OUTCOME=quota STUB_STUB1_WRITES='foreign.txt=foreign edit' fb_run || rc=$?
  assert_eq 6 "$rc" "foreign model takes precedence over timeout"
  sdir=$(only_stage)
  assert_file "$sdir/round-1/adapter.result"
  assert_no_file "$sdir/round-1/adapter.timed-out"
  assert_no_file "$sdir/round-2"
  assert_no_file "$TEST_TMP/repo/foreign.txt"
  assert_eq 'foreign edit' "$(cat "$sdir/checkout/foreign.txt")" "foreign edit retained for review"
  jq -e '.status == "foreign" and .reason == "foreign_model" and .disposition == "retained" and
    .provider_status == "failed" and .session == "foreign-session"' "$sdir/round-1/summary.json" >/dev/null || fail "foreign round summary"
}

test_round_timeout_rejects_invalid_values_before_state_changes() {
  local invalid rc sdir
  impl_env
  make_repo "$TEST_TMP/repo"
  for invalid in '' 0 000 -2 +2 1.5 '2 ' 2147483648 9223372036854775808; do
    rc=0
    IMPL_ROUND_TIMEOUT=$invalid impl_run --pick stub:a:low || rc=$?
    assert_eq 2 "$rc" "invalid timeout [$invalid]"
    grep -q 'IMPL_ROUND_TIMEOUT must be a whole number' "$TEST_TMP/err" || fail "invalid timeout diagnosis [$invalid]"
    assert_no_file "$STATE"
    assert_no_file "$TEST_TMP/repo/.git/ai-impl.lock"
  done

  IMPL_ROUND_TIMEOUT=2147483647 impl_run --pick stub:a:low || fail "max timeout: $(cat "$TEST_TMP/err")"
  sdir=$(only_stage)
  printf 'Continue\n' >"$TEST_TMP/feedback.md"
  cp "$sdir/picks" "$TEST_TMP/picks"
  rc=0
  IMPL_ROUND_TIMEOUT=1m "$IMPL" resume "${sdir##*/}" "$TEST_TMP/feedback.md" --pick stub:b:low >"$TEST_TMP/out2" 2>"$TEST_TMP/err2" || rc=$?
  assert_eq 2 "$rc" "invalid resume timeout"
  grep -q 'IMPL_ROUND_TIMEOUT must be a whole number' "$TEST_TMP/err2" || fail "invalid resume timeout diagnosis"
  assert_no_file "$sdir/round-2"
  cmp "$TEST_TMP/picks" "$sdir/picks" || fail "invalid timeout changed the stage's picks"
  assert_no_file "$TEST_TMP/repo/.git/ai-impl.lock"
}
