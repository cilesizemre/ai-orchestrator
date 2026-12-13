#!/bin/bash

score_setup() {
  impl_env
  make_repo "$TEST_TMP/repo"
}

test_score_no_rank_refusal() {
  local rc=0
  score_setup
  AI_COORDINATOR_MODEL=claude-opus-5-5 STUB_MODEL=claude-fable-5-2 impl_run --pick stub:x:max || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq ok "$(summary_value status "$TEST_TMP/out")" "status"
  assert_eq 65 "$(summary_value score "$TEST_TMP/out")" "score"
  if grep -q '^fallback:' "$TEST_TMP/out"; then fail "unexpected fallback: $(cat "$TEST_TMP/out")"; fi
}

test_score_unranked() {
  local rc=0
  score_setup
  STUB_MODEL=stub/unknown impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq unranked "$(summary_value score "$TEST_TMP/out")" "score"
  if grep -q '^WARNING: unranked' "$TEST_TMP/out"; then fail "unexpected warning: $(cat "$TEST_TMP/out")"; fi
}

test_score_with_effort() {
  local rc=0
  score_setup
  STUB_MODEL=claude-opus-5-5 impl_run --pick stub:x:high || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq 52 "$(summary_value score "$TEST_TMP/out")" "score"
}

test_score_without_coordinator() {
  local rc=0
  score_setup
  impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  if grep -q 'WARNING: no coordinator model' "$TEST_TMP/out" "$TEST_TMP/err"; then fail "unexpected warning: $(cat "$TEST_TMP/out")"; fi
}

test_score_usage_without_quota_api() {
  local rc=0 out
  impl_env
  out=$(AI_IMPL_CHAIN="stub1, stub2" "$IMPL" usage) || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq "stub1: no quota API (quota is detected when a run fails)
stub2: no quota API (quota is detected when a run fails)" "$out" "chain output"
  out=$("$IMPL" usage stub2) || rc=$?
  assert_eq "stub2: no quota API (quota is detected when a run fails)" "$out" "one backend"
}

test_score_usage_unknown_backend() {
  local rc=0
  impl_env
  "$IMPL" usage nosuch >"$TEST_TMP/out" 2>&1 || rc=$?
  assert_eq 2 "$rc" "exit"
  assert_eq "nosuch: no adapter" "$(cat "$TEST_TMP/out")" "output"
  rc=0
  AI_IMPL_CHAIN="" "$IMPL" usage >/dev/null 2>&1 || rc=$?
  assert_eq 2 "$rc" "exit with an empty chain"
}

test_score_usage_uses_adapter_usage() {
  local out
  impl_env
  printf 'adapter_usage() { echo "stub2: 40%% left"; }\n' >>"$IMPL_ADAPTER_DIR/stub2.sh"
  out=$(AI_IMPL_CHAIN=stub2,stub1 "$IMPL" usage)
  assert_eq "stub2: 40% left
stub1: no quota API (quota is detected when a run fails)" "$out" "output"
}

test_score_quota_exit_without_round() {
  local rc=0
  score_setup
  STUB_PRECHECK=9 impl_run --pick stub:x:low || rc=$?
  assert_eq 9 "$rc" "exit"
  assert_eq quota "$(summary_value status "$TEST_TMP/out")" "status"
  assert_no_file "$STATE"
}

test_score_opencode_models() {
  local rc=0
  score_setup
  STUB_MODEL=opencode-go/minimax-m3 impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq 19 "$(summary_value score "$TEST_TMP/out")" "score"
  rm -rf "$STATE"
  STUB_MODEL=opencode-go/qwen3.8-max impl_run --pick stub:x:medium || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq 34 "$(summary_value score "$TEST_TMP/out")" "score"
  rm -rf "$STATE"
  STUB_MODEL=opencode-go/glm-5.3 impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq 23 "$(summary_value score "$TEST_TMP/out")" "score"
  rm -rf "$STATE"
  STUB_MODEL=opencode-go/glm-5.3 impl_run --pick stub:x:high || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq 32 "$(summary_value score "$TEST_TMP/out")" "score"
  rm -rf "$STATE"
  STUB_MODEL=opencode-go/kimi-k3 impl_run --pick stub:x:low || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq 17 "$(summary_value score "$TEST_TMP/out")" "score"
  rm -rf "$STATE"
  STUB_MODEL=opencode-go/kimi-k3 impl_run --pick stub:x:max || rc=$?
  assert_eq 0 "$rc" "exit"
  assert_eq unranked "$(summary_value score "$TEST_TMP/out")" "score"
}
