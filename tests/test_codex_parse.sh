#!/bin/bash

CX_ROOT=$REPO

cx_parse_fixture() {
  local status=$1 code=$2
  IMPL_HOME=$CX_ROOT
  . "$IMPL_HOME/lib/core-lib.sh"
  . "$IMPL_HOME/adapters/codex.sh"
  mkdir -p "$TEST_TMP/round"
  jq -n --arg status "$status" '{type:"codex_result",complete:true,status:$status,session:"thread-test",model:"gpt-test",effort:"high",report:"done",tokens:{inputTokens:2},error:null}' > "$TEST_TMP/round/child.out"
  CHILD_RC=$code
  adapter_parse "$TEST_TMP/round"
}

test_codex_parse_complete_results() {
  cx_parse_fixture ok 0
  assert_eq ok "$O_STATUS" "successful result"
  assert_eq thread-test "$O_SESSION" "thread id"
  assert_eq gpt-test "$O_MODELS" "confirmed model"
  cx_parse_fixture quota 1
  assert_eq quota "$O_STATUS" "structured quota"
  cx_parse_fixture failed 1
  assert_eq failed "$O_STATUS" "normal failure"
  cx_parse_fixture ok 143
  assert_eq failed "$O_STATUS" "child termination"
}

test_codex_parse_partial_or_invalid_is_failed() {
  cx_parse_fixture ok 0
  printf 'not-json\n' >> "$TEST_TMP/round/child.out"
  adapter_parse "$TEST_TMP/round"
  assert_eq failed "$O_STATUS" "malformed transport"
  printf '{"type":"codex_result","complete":true,"status":"quota"}\n' > "$TEST_TMP/round/child.out"
  CHILD_RC=1
  adapter_parse "$TEST_TMP/round"
  assert_eq failed "$O_STATUS" "unconfirmed quota cannot trigger rollback"
  printf '{"type":"codex_result","complete":false,"status":"failed","error":"auth missing","exit_hint":4}\n' > "$TEST_TMP/round/child.out"
  adapter_parse "$TEST_TMP/round"
  assert_eq 4 "$O_EXIT_HINT" "authentication exit"
}

test_codex_parse_redacts_command_argv() {
  local long line
  cx_parse_fixture ok 0
  long=$(printf 'z%.0s' $(seq 1 300))
  jq -n --arg long "$long" '{type:"codex_result",complete:true,status:"ok",session:"thread-test",model:"gpt-test",effort:"high",report:"done",tokens:{},error:null,
    commands:[{argv:["tool","--api-key","xyz"],exit_code:0},{argv:["tool","--api-key=xyz"],exit_code:0},{argv:["echo",$long],exit_code:0}]}' > "$TEST_TMP/round/child.out"
  adapter_parse "$TEST_TMP/round"
  grep -qF 'codex_command: ["tool","--api-key","[redacted]"] exit 0' <<< "$O_NOTES" || fail "space form not redacted: $O_NOTES"
  grep -qF 'codex_command: ["tool","--api-key=[redacted]"] exit 0' <<< "$O_NOTES" || fail "equals form not redacted: $O_NOTES"
  if grep -q xyz <<< "$O_NOTES"; then fail "argv secret leaked: $O_NOTES"; fi
  while IFS= read -r line; do
    case $line in codex_command:*) [ "${#line}" -le 200 ] || fail "codex_command note longer than 200 chars" ;; esac
  done <<< "$O_NOTES"
}

test_codex_parse_incomplete_and_warnings() {
  local n=0
  cx_parse_fixture ok 0
  printf '{"type":"codex_result","complete":false,"status":"failed","session":"thread-test","error":"turn cut"}\n' > "$TEST_TMP/round/child.out"
  CHILD_RC=2
  adapter_parse "$TEST_TMP/round"
  assert_eq failed "$O_STATUS" "cut turn status"
  assert_eq 1 "$O_INCOMPLETE" "cut turn with a thread id"
  grep -qxF 'ERROR: child output is incomplete: the Codex turn did not finish' <<< "$O_NOTES" || fail "incomplete note: $O_NOTES"
  n=$((n + 1))
  printf '{"type":"codex_result","complete":false,"status":"failed","error":"login required"}\n' > "$TEST_TMP/round/child.out"
  adapter_parse "$TEST_TMP/round"
  assert_eq 0 "$O_INCOMPLETE" "no thread id means not started"
  n=$((n + 1))
  jq -n -c '{type:"codex_result",complete:true,status:"ok",session:"thread-test",effort:"high",report:"",tokens:{},error:null}' > "$TEST_TMP/round/child.out"
  CHILD_RC=0
  adapter_parse "$TEST_TMP/round"
  assert_eq ok "$O_STATUS" "unconfirmed model with an empty report"
  assert_eq unconfirmed "$O_MODELS" "models"
  grep -qxF 'WARNING: Codex did not report its model; cannot confirm it' <<< "$O_NOTES" || fail "model warning: $O_NOTES"
  grep -qxF 'WARNING: the child finished with an empty report' <<< "$O_NOTES" || fail "report warning: $O_NOTES"
  n=$((n + 1))
  cx_parse_fixture ok 0
  jq -c . "$TEST_TMP/round/child.out" > "$TEST_TMP/round/one-line"
  { cat "$TEST_TMP/round/one-line"; printf 'warning: junk\n'; } > "$TEST_TMP/round/child.out"
  adapter_parse "$TEST_TMP/round"
  assert_eq failed "$O_STATUS" "junk after the result"
  assert_eq thread-test "$O_SESSION" "result still read"
  grep -qxF 'ERROR: 1 unparsable lines in child.out (first: warning: junk)' <<< "$O_NOTES" || fail "bad line note: $O_NOTES"
  n=$((n + 1))
  assert_eq 4 "$n" "cases checked"
}

cx_core_fixture() {
  impl_env
  make_repo "$TEST_TMP/repo"
  mkdir -p "$TEST_TMP/bin"
  CODEX_BIN="$TEST_TMP/bin/codex"
  cp "$REPO/tests/fixtures/codex/fake_codex.py" "$CODEX_BIN"
  chmod +x "$CODEX_BIN"
  cp "$REPO/adapters/codex.sh" "$IMPL_ADAPTER_DIR/codex.sh"
  AI_IMPL_CHAIN=codex,stub
  export CODEX_BIN AI_IMPL_CHAIN
}

test_codex_usage_labels_windows_by_duration() {
  local actual
  cx_core_fixture

  printf '%s\n' '{"rateLimitsResponse":{"ordinaryUsageAllowed":true,"rateLimits":{"primary":{"usedPercent":29,"windowDurationMins":10080,"resetsAt":1796649560},"secondary":null}}}' > "$TEST_TMP/repo/scenario.json"
  actual=$(cd "$TEST_TMP/repo" && "$IMPL" usage codex)
  assert_eq "codex: seven_day: 71% left, resets 2026-12-07T13:19:20Z" "$actual" "weekly-only primary window"

  printf '%s\n' '{"rateLimitsResponse":{"ordinaryUsageAllowed":true,"rateLimits":{"primary":{"usedPercent":29,"windowDurationMins":10080},"secondary":{"usedPercent":10,"windowDurationMins":300}}}}' > "$TEST_TMP/repo/scenario.json"
  actual=$(cd "$TEST_TMP/repo" && "$IMPL" usage codex)
  assert_eq $'codex: seven_day: 71% left, resets unknown\ncodex: five_hour: 90% left, resets unknown' "$actual" "independent window duration labels"

  printf '%s\n' '{"rateLimitsResponse":{"ordinaryUsageAllowed":true,"rateLimits":{"primary":{"usedPercent":20,"windowDurationMins":1440},"secondary":{"usedPercent":40,"windowDurationMins":null}}}}' > "$TEST_TMP/repo/scenario.json"
  actual=$(cd "$TEST_TMP/repo" && "$IMPL" usage codex)
  assert_eq $'codex: 1440m: 80% left, resets unknown\ncodex: secondary_window: 60% left, resets unknown' "$actual" "other and unspecified durations"
}

test_codex_helper_child_git_env() {
  IMPL_HOME=$CX_ROOT
  . "$IMPL_HOME/lib/core-lib.sh"
  . "$IMPL_HOME/adapters/codex.sh"
  make_repo "$TEST_TMP/repo"
  REPO="$TEST_TMP/repo"
  CX_BIN="$TEST_TMP/fake-codex"
  cp "$IMPL_HOME/tests/fixtures/codex/fake_codex.py" "$CX_BIN"
  chmod +x "$CX_BIN"
  printf '{"git_probe":true}\n' > "$REPO/scenario.json"
  GIT_DIR=/tmp/x cx_helper check > "$TEST_TMP/check.out" || fail "check failed: $(cat "$TEST_TMP/check.out")"
  assert_child_git_env "$REPO/git-probe"
}

test_codex_core_run_and_resume() {
  local rc=0 stage
  cx_core_fixture
  impl_run --pick codex:gpt-test:high || rc=$?
  assert_eq 0 "$rc" "run exit"
  stage=$(only_stage)
  assert_eq thread-test "$(cat "$stage/round-1/session")" "session persisted"
  grep -qxF -- "$(cat "$REPO/config/impl-child-rules.md")" "$stage/round-1/codex-rules.md" || fail "child rules missing"
  printf 'Review feedback.\n' > "$TEST_TMP/feedback.md"
  "$IMPL" resume "${stage##*/}" "$TEST_TMP/feedback.md" --pick codex:gpt-test:high > "$TEST_TMP/out" 2> "$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "resume exit"
  assert_eq thread-test "$(cat "$stage/round-2/session")" "session resumed"
  jq -e '.threadId == "thread-test"' "$TEST_TMP/repo/thread-request.json" >/dev/null || fail "thread/resume did not receive persisted id"
}

test_codex_core_quota_fallback_preserves_user_changes() {
  local rc=0
  cx_core_fixture
  printf '{"status":"quota"}\n' > "$TEST_TMP/repo/scenario.json"
  printf 'user change\n' >> "$TEST_TMP/repo/README"
  STUB_WRITES='new.txt=fallback' impl_run --pick codex:gpt-test:high --pick stub:x:high || rc=$?
  assert_eq 0 "$rc" "fallback exit"
  grep -q 'user change' "$TEST_TMP/repo/README" || fail "user changes lost"
  assert_eq fallback "$(cat "$TEST_TMP/repo/new.txt")" "fallback ran"
  grep -q 'codex quota -> stub' "$TEST_TMP/out" || fail "fallback not reported"
}

test_codex_check_formats_auth_and_transport_errors() {
  local rc=0
  cx_core_fixture
  AI_IMPL_CHAIN=codex "$IMPL" check --repo "$TEST_TMP/repo" > "$TEST_TMP/out" || rc=$?
  assert_eq 0 "$rc" "check exit when signed in"
  grep -qxF 'auth: chatgpt' "$TEST_TMP/out" || fail "check did not confirm ChatGPT auth"
  printf '{"auth":"apiKey"}\n' > "$TEST_TMP/repo/scenario.json"
  AI_IMPL_CHAIN=codex "$IMPL" check --repo "$TEST_TMP/repo" > "$TEST_TMP/out" || rc=$?
  assert_eq 4 "$rc" "check exit with no ChatGPT auth"
  local login_home="$TEST_TMP/login home"
  local bundled_binary="$TEST_TMP/bundled codex"
  cp "$CODEX_BIN" "$bundled_binary"
  CODEX_HOME="$login_home" CODEX_BIN="$bundled_binary" AI_IMPL_CHAIN=codex \
    "$IMPL" check --repo "$TEST_TMP/repo" > "$TEST_TMP/out" || rc=$?
  assert_eq 4 "$rc" "check exit with a bundled Codex and unsigned-in account"
  local expected
  expected=$(printf 'auth: missing (run: mkdir -p -m 700 %q && CODEX_HOME=%q %q login)' "$login_home" "$login_home" "$bundled_binary")
  grep -qxF "$expected" "$TEST_TMP/out" || fail "check did not include the runnable Codex login command"
  if grep -q 'codex_result' "$TEST_TMP/out"; then fail "check printed raw helper JSON"; fi
  printf '{"check_error":true}\n' > "$TEST_TMP/repo/scenario.json"
  AI_IMPL_CHAIN=codex "$IMPL" check --repo "$TEST_TMP/repo" > "$TEST_TMP/out" || rc=$?
  assert_eq 2 "$rc" "check exit on protocol error"
  grep -qxF 'codex: app-server closed before completing the operation' "$TEST_TMP/out" || fail "check did not show the protocol error"
}

test_codex_core_interrupted_turn_resume() {
  local rc=0 stage
  cx_core_fixture
  printf '{"truncate":true}\n' > "$TEST_TMP/repo/scenario.json"
  impl_run --pick codex:gpt-test:high || rc=$?
  assert_eq 5 "$rc" "cut turn exit"
  assert_eq child_incomplete "$(summary_value reason "$TEST_TMP/out")" "cut turn reason"
  stage=$(only_stage)
  assert_eq thread-test "$(cat "$stage/round-1/session")" "cut turn session persisted"
  grep -qxF 'implemented' "$TEST_TMP/out" || fail "partial report missing"
  rm "$TEST_TMP/repo/scenario.json"
  printf 'Review feedback.\n' > "$TEST_TMP/feedback.md"
  rc=0
  "$IMPL" resume "${stage##*/}" "$TEST_TMP/feedback.md" --pick codex:gpt-test:high > "$TEST_TMP/out" 2> "$TEST_TMP/err" || rc=$?
  assert_eq 0 "$rc" "resume exit"
  jq -e '.threadId == "thread-test"' "$TEST_TMP/repo/thread-request.json" >/dev/null || fail "resume lost the cut turn session"
}

test_codex_core_timeout_preserves_partial_turn() {
  local rc=0 stage
  cx_core_fixture
  printf '{"wait":true}\n' > "$TEST_TMP/repo/scenario.json"
  IMPL_ROUND_TIMEOUT=2 impl_run --pick codex:gpt-test:high || rc=$?
  assert_eq 5 "$rc" "timed out exit"
  assert_eq child_incomplete "$(summary_value reason "$TEST_TMP/out")" "timed out reason"
  stage=$(only_stage)
  assert_eq thread-test "$(cat "$stage/round-1/session")" "timed out session persisted"
  grep -qxF 'ERROR: timed out after 2 seconds' "$TEST_TMP/out" || fail "timeout note missing"
  grep -qxF 'implemented' "$TEST_TMP/out" || fail "timed out report missing"
}

test_codex_core_unauthorized_exit() {
  local rc=0
  cx_core_fixture
  printf '{"status":"failed","error":{"codexErrorInfo":"unauthorized"}}\n' > "$TEST_TMP/repo/scenario.json"
  impl_run --pick codex:gpt-test:high || rc=$?
  assert_eq 4 "$rc" "auth exit"
  assert_eq credentials_missing "$(summary_value reason "$TEST_TMP/out")" "auth reason"
  assert_eq thread-test "$(cat "$(only_stage)/round-1/session")" "auth failure session persisted"
}

test_codex_core_limit_clamps_resolved_effort() {
  local rc=0
  cx_core_fixture
  printf '{"efforts":["medium","xhigh"]}\n' > "$TEST_TMP/repo/scenario.json"
  AI_IMPL_LIMITS=codex:high impl_run --pick codex:gpt-test:high || rc=$?
  assert_eq 0 "$rc" "run exit with effort limit"
  jq -e '.effort == "medium"' "$TEST_TMP/repo/turn-request.json" >/dev/null || fail "Codex turn exceeded the effort limit"
  grep -qxF 'tokens: in 30, cache_read 6, cache_write 3, out 12, reasoning 9' "$TEST_TMP/out" || fail "round total missing from the notes"
}
